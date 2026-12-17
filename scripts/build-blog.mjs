#!/usr/bin/env node
// Fractional IT blog builder.
//
// Turns every blog/YYYY-MM-DD.md (or YYYY-MM-DD-anything.md) into a static page,
// then writes the blog index, an RSS feed and the sitemap. Runs on every
// Cloudflare Pages deploy (build command: node scripts/build-blog.mjs).
//
// Zero dependencies on purpose: nothing to npm install, nothing to go stale,
// no third-party code in the build.
//
// Post rules:
//   - File name is the publish date: blog/2026-12-17.md -> fractionalit.io/blog/2026-12-17
//   - First "# Heading" line is the post title (falls back to the date).
//   - First paragraph is the summary shown on the blog index and in search results.
//   - Dates in the future (Mountain time) are held back until a deploy on/after that date.
//   - Images: upload them into blog/ and reference them as ![alt text](my-photo.jpg).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BLOG_DIR = path.join(ROOT, "blog");
const SITE = "https://fractionalit.io";
const TZ = "America/Denver";

// Pages that are always in the sitemap, independent of the blog.
const STATIC_PAGES = [
  { loc: "/", changefreq: "monthly", priority: "1.0", file: "index.html" },
  { loc: "/passwords", changefreq: "yearly", priority: "0.5", file: "passwords.html" },
];

const POST_FILE = /^(\d{4})-(\d{2})-(\d{2})(-[a-z0-9-]+)?\.md$/i;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const slugify = (s) =>
  s.toLowerCase().replace(/<[^>]+>/g, "").replace(/&[a-z#0-9]+;/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function todayInMontana() {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function prettyDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", {
    timeZone: "UTC", year: "numeric", month: "long", day: "numeric",
  });
}

function validDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// ---------------------------------------------------------------------------
// Markdown -> HTML (CommonMark-ish subset: headings, paragraphs, emphasis,
// links, images, inline/fenced code, block quotes, nested lists, tables, rules)
// Raw HTML in posts is escaped, never passed through.
// ---------------------------------------------------------------------------

function safeUrl(url) {
  const u = url.trim().replace(/&amp;/g, "&");
  if (/^(javascript|vbscript|data):/i.test(u.replace(/[\s\u0000-\u001f]/g, ""))) return "#";
  return esc(u);
}

function isExternal(url) {
  return /^https?:\/\//i.test(url) && !/^https?:\/\/(www\.)?fractionalit\.io(\/|$)/i.test(url);
}

function inline(src) {
  const stash = [];
  const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;

  let s = src;

  // code spans first, so nothing inside them is touched
  s = s.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, __, code) => keep(`<code>${esc(code.trim())}</code>`));

  // backslash escapes
  s = s.replace(/\\([\\`*_{}\[\]()#+\-.!|~>])/g, (_, ch) => keep(esc(ch)));

  // autolinks <https://...>
  s = s.replace(/<(https?:\/\/[^\s>]+)>/g, (_, url) =>
    keep(`<a href="${safeUrl(url)}"${isExternal(url) ? ' target="_blank" rel="noopener"' : ""}>${esc(url)}</a>`));

  // images ![alt](src "title")
  s = s.replace(/!\[([^\]]*)\]\(\s*<?([^\s)>]+)>?(?:\s+"([^"]*)")?\s*\)/g, (_, alt, url, title) =>
    keep(`<img src="${safeUrl(url)}" alt="${esc(alt)}"${title ? ` title="${esc(title)}"` : ""} loading="lazy">`));

  // links [text](href "title")
  s = s.replace(/\[([^\]]+)\]\(\s*<?([^\s)>]+)>?(?:\s+"([^"]*)")?\s*\)/g, (_, text, url, title) => {
    const ext = isExternal(url) ? ' target="_blank" rel="noopener"' : "";
    return keep(`<a href="${safeUrl(url)}"${title ? ` title="${esc(title)}"` : ""}${ext}>`) + text + keep("</a>");
  });

  s = esc(s);

  // bare URLs
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,:;"')\]])/g, (_, pre, url) =>
    pre + keep(`<a href="${url}"${isExternal(url) ? ' target="_blank" rel="noopener"' : ""}>${url}</a>`));

  s = s
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "<strong>$2</strong>")
    .replace(/(^|[^\w*])\*(?=\S)([\s\S]*?\S)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=\S)([\s\S]*?\S)_(?!\w)/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
    .replace(/(?: {2,}|\\)\n/g, "<br>\n");

  // restore stashed fragments (may be nested, so loop)
  while (/\u0000\d+\u0000/.test(s)) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[i]);
  return s;
}

const RE = {
  fence: /^ {0,3}(```+|~~~+)\s*([\w+-]*)\s*$/,
  heading: /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/,
  hr: /^ {0,3}([-*_])(\s*\1){2,}\s*$/,
  quote: /^ {0,3}>\s?/,
  list: /^( *)([-*+]|\d{1,9}[.)])\s+(.*)$/,
  tableSep: /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/,
};

function splitRow(line) {
  return line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
}

function startsBlock(line, next) {
  return RE.fence.test(line) || RE.heading.test(line) || RE.hr.test(line) || RE.quote.test(line) ||
    RE.list.test(line) || (line.includes("|") && next !== undefined && RE.tableSep.test(next) && next.includes("-"));
}

function blocks(lines, ctx) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) { i++; continue; }

    // fenced code
    let m = line.match(RE.fence);
    if (m) {
      const fence = m[1], lang = m[2];
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[0].repeat(fence.length))) body.push(lines[i++]);
      i++;
      out.push(`<pre><code${lang ? ` class="language-${esc(lang)}"` : ""}>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }

    // heading
    m = line.match(RE.heading);
    if (m) {
      let level = m[1].length;
      const html = inline(m[2]);
      if (level === 1 && ctx.top && ctx.title === undefined) { ctx.title = m[2]; i++; continue; }
      if (level === 1) level = 2; // the page already has its <h1>
      let id = slugify(html) || `section-${ctx.ids.size + 1}`;
      while (ctx.ids.has(id)) id += "-x";
      ctx.ids.add(id);
      out.push(`<h${level} id="${id}">${html}</h${level}>`);
      i++;
      continue;
    }

    // horizontal rule
    if (RE.hr.test(line)) { out.push("<hr>"); i++; continue; }

    // block quote
    if (RE.quote.test(line)) {
      const body = [];
      while (i < lines.length && lines[i].trim() && (RE.quote.test(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) {
        body.push(lines[i].replace(RE.quote, ""));
        i++;
      }
      out.push(`<blockquote>\n${blocks(body, { ...ctx, top: false })}\n</blockquote>`);
      continue;
    }

    // table
    if (line.includes("|") && lines[i + 1] !== undefined && RE.tableSep.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) =>
        c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : "");
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
      const cell = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ""}>${inline(c)}</${tag}>`;
      out.push(
        `<div class="table-wrap"><table>\n<thead><tr>${head.map((c, k) => cell("th", c, k)).join("")}</tr></thead>\n<tbody>\n` +
        rows.map((r) => `<tr>${head.map((_, k) => cell("td", r[k] ?? "", k)).join("")}</tr>`).join("\n") +
        `\n</tbody>\n</table></div>`);
      continue;
    }

    // list
    m = line.match(RE.list);
    if (m) {
      const baseIndent = m[1].length;
      const ordered = /\d/.test(m[2]);
      const start = ordered ? parseInt(m[2], 10) : 1;
      const items = [];
      let loose = false;
      let sawBlank = false;
      while (i < lines.length) {
        const lm = lines[i].match(RE.list);
        if (lm && lm[1].length === baseIndent && /\d/.test(lm[2]) === ordered) {
          if (sawBlank) loose = true;
          sawBlank = false;
          const contentIndent = lm[1].length + lm[2].length + 1;
          const item = [lm[3]];
          i++;
          while (i < lines.length) {
            const l = lines[i];
            if (!l.trim()) {
              // a blank line continues the item only if indented content follows
              const nxt = lines.slice(i + 1).find((x) => x.trim());
              if (nxt !== undefined && nxt.search(/\S/) >= contentIndent) { item.push(""); i++; sawBlank = true; continue; }
              sawBlank = true;
              i++;
              break;
            }
            const ind = l.search(/\S/);
            if (ind >= contentIndent || (ind > baseIndent && RE.list.test(l))) { item.push(l.slice(Math.min(ind, contentIndent))); i++; continue; }
            if (!sawBlank && !startsBlock(l, lines[i + 1]) && ind > baseIndent - 1 && !RE.list.test(l)) { item.push(l.trim()); i++; continue; }
            break;
          }
          if (item.includes("")) loose = true;
          items.push(item);
          // stop if the next non-blank line is not another item of this list
          const nxt = lines[i] !== undefined && lines[i].match(RE.list);
          if (!nxt || nxt[1].length !== baseIndent || /\d/.test(nxt[2]) !== ordered) break;
        } else break;
      }
      const tag = ordered ? "ol" : "ul";
      const rendered = items.map((it) => {
        const inner = blocks(it, { ...ctx, top: false });
        return `<li>${loose ? inner : inner.replace(/^<p>([\s\S]*?)<\/p>/, "$1")}</li>`;
      });
      out.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>\n${rendered.join("\n")}\n</${tag}>`);
      continue;
    }

    // paragraph
    const para = [];
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !startsBlock(lines[i], lines[i + 1]))) {
      para.push(lines[i].replace(/^ {0,3}/, ""));
      i++;
    }
    const text = para.join("\n");
    if (ctx.top && ctx.summary === undefined) ctx.summary = text;
    out.push(`<p>${inline(text)}</p>`);
  }
  return out.join("\n");
}

function renderMarkdown(md) {
  const ctx = { top: true, ids: new Set(), title: undefined, summary: undefined };
  const html = blocks(md.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), ctx);
  return { html, title: ctx.title, summary: ctx.summary };
}

// Markdown inline text -> plain text (for <title>, meta description, RSS)
function plain(md) {
  const div = inline(md || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  return div.replace(/\s+/g, " ").trim();
}

function clip(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return cut.slice(0, cut.lastIndexOf(" ") > max * 0.6 ? cut.lastIndexOf(" ") : cut.length).replace(/[\s,;:.-]+$/, "") + "…";
}

// ---------------------------------------------------------------------------
// page template (matches the /passwords look: dark navy, Oswald + Nunito)
// ---------------------------------------------------------------------------

const STYLE = `
  :root {
    --navy: #025492; --navy-dark: #01375f; --navy-deep: #0a1628;
    --gold: #ffc900; --gold-dark: #b27409; --sky: #65c6f4; --white: #ffffff;
    --text-dim: rgba(255,255,255,0.78); --text-mute: rgba(255,255,255,0.5);
    --panel: rgba(255,255,255,0.04); --panel-edge: rgba(255,255,255,0.13);
    --font-title: 'Oswald', sans-serif; --font-body: 'Nunito', sans-serif;
    --font-mono: ui-monospace, "SF Mono", "Cascadia Code", "Consolas", "Liberation Mono", monospace;
  }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html { background: var(--navy-deep); scroll-behavior: smooth; }
  body {
    font-family: var(--font-body); color: var(--text-dim); font-size: 18px; line-height: 1.75;
    min-height: 100vh; position: relative;
    background:
      radial-gradient(circle at 12% 8%, rgba(101,198,244,0.08) 0%, transparent 58%),
      radial-gradient(circle at 88% 0%, rgba(255,201,0,0.05) 0%, transparent 52%),
      linear-gradient(140deg, #0a1628 0%, #01375f 58%, #025492 135%);
    background-attachment: fixed;
  }
  body::before {
    content: ""; position: fixed; inset: 0; pointer-events: none; z-index: 0;
    background-image:
      linear-gradient(rgba(101,198,244,0.035) 1px, transparent 1px),
      linear-gradient(90deg, rgba(101,198,244,0.035) 1px, transparent 1px);
    background-size: 56px 56px;
  }
  a { color: inherit; text-decoration: none; }
  img { max-width: 100%; height: auto; }
  .wrap { position: relative; z-index: 1; max-width: 780px; margin: 0 auto; padding: 0 28px 96px; }

  .brandbar { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 28px 0 8px; }
  .brandbar img { height: 52px; width: auto; display: block; }
  .crumbs { font-family: var(--font-title); font-size: 14px; font-weight: 500; letter-spacing: 0.6px; display: flex; gap: 22px; }
  .crumbs a { color: var(--text-dim); transition: color .3s ease; }
  .crumbs a:hover { color: var(--gold); }

  header { padding: 48px 0 32px; border-bottom: 1px solid var(--panel-edge); margin-bottom: 40px; }
  .eyebrow {
    font-family: var(--font-body); font-size: 11px; font-weight: 800; letter-spacing: 2.5px;
    text-transform: uppercase; color: var(--gold); margin-bottom: 14px; display: inline-block;
  }
  h1 {
    font-family: var(--font-title); font-weight: 600; font-size: clamp(34px, 5.5vw, 52px);
    line-height: 1.1; letter-spacing: 0.2px; color: var(--white);
  }
  .lede { margin-top: 18px; max-width: 62ch; }
  /* Oswald has no true italic: emphasis in headings is gold, upright (same as /passwords) */
  h1 em, h2 em, h3 em, h4 em, h5 em, h6 em { font-style: normal; color: var(--gold); }

  /* ---------- article body ---------- */
  .post > * + * { margin-top: 1.1em; }
  .post h2, .post h3, .post h4, .post h5, .post h6 {
    font-family: var(--font-title); color: var(--white); line-height: 1.2; letter-spacing: 0.2px;
    margin-top: 1.9em; scroll-margin-top: 24px;
  }
  .post h2 { font-size: 30px; font-weight: 600; }
  .post h3 { font-size: 23px; font-weight: 500; }
  .post h4, .post h5, .post h6 { font-size: 19px; font-weight: 500; }
  .post strong { color: var(--white); font-weight: 700; }
  .post em { font-style: italic; }
  .post a { color: var(--gold); border-bottom: 1px solid rgba(255,201,0,0.4); transition: border-color .3s ease; }
  .post a:hover { border-bottom-color: var(--gold); }
  .post ul, .post ol { padding-left: 1.4em; }
  .post li + li { margin-top: 0.35em; }
  .post li > ul, .post li > ol { margin-top: 0.35em; }
  .post li::marker { color: var(--gold); }
  .post blockquote {
    border-left: 4px solid var(--gold); background: var(--panel); border-radius: 0 10px 10px 0;
    padding: 16px 22px; color: var(--white);
  }
  .post blockquote > * + * { margin-top: 0.8em; }
  .post hr { border: 0; border-top: 1px solid var(--panel-edge); margin: 2.4em 0; }
  .post img { display: block; border-radius: 10px; border: 1px solid var(--panel-edge); margin-left: auto; margin-right: auto; }
  .post code {
    font-family: var(--font-mono); font-size: 0.82em; color: var(--sky); background: var(--panel);
    border: 1px solid var(--panel-edge); padding: 1px 6px; border-radius: 4px;
  }
  .post pre {
    background: var(--navy-deep); border: 1px solid var(--panel-edge); border-radius: 10px;
    padding: 16px 18px; overflow-x: auto; line-height: 1.6;
  }
  .post pre code { background: none; border: 0; padding: 0; font-size: 14px; color: var(--white); }
  .table-wrap { overflow-x: auto; }
  .post table { border-collapse: collapse; width: 100%; font-size: 16px; }
  .post th, .post td { border: 1px solid var(--panel-edge); padding: 8px 12px; text-align: left; }
  .post th { font-family: var(--font-title); font-weight: 500; color: var(--white); background: var(--panel); }

  /* ---------- call to action ---------- */
  .cta {
    margin-top: 64px; padding: 28px 28px 30px; border-radius: 12px;
    background: linear-gradient(135deg, rgba(255,201,0,0.14) 0%, rgba(255,201,0,0.05) 100%);
    border: 1px solid rgba(255,201,0,0.45); border-left: 4px solid var(--gold);
  }
  .cta h2 { font-family: var(--font-title); font-weight: 600; font-size: 26px; line-height: 1.2; color: var(--white); margin-bottom: 8px; }
  .cta p { font-size: 16px; margin-bottom: 20px; max-width: 60ch; }
  .btn {
    display: inline-block; font-family: var(--font-title); font-size: 15px; font-weight: 500; letter-spacing: 0.6px;
    padding: 13px 28px; border-radius: 6px; border: 2px solid var(--gold); background: var(--gold); color: var(--navy-deep);
    transition: all .3s ease;
  }
  .btn:hover { background: var(--gold-dark); border-color: var(--gold-dark); color: var(--white); transform: translateY(-2px); box-shadow: 0 8px 28px rgba(255,201,0,0.35); }

  .post-nav { display: flex; justify-content: space-between; gap: 20px; margin-top: 48px; flex-wrap: wrap; }
  .post-nav a { display: block; max-width: 48%; font-size: 15px; color: var(--text-dim); transition: color .3s ease; }
  .post-nav a:hover { color: var(--gold); }
  .post-nav .dir { display: block; font-size: 11px; font-weight: 800; letter-spacing: 2.5px; text-transform: uppercase; color: var(--text-mute); }
  .post-nav .next { margin-left: auto; text-align: right; }

  /* ---------- blog index ---------- */
  .entries { list-style: none; display: flex; flex-direction: column; gap: 18px; }
  .entry a {
    display: block; background: var(--panel); border: 1px solid var(--panel-edge); border-radius: 12px;
    padding: 24px 26px; transition: border-color .3s ease, transform .3s ease;
  }
  .entry a:hover { border-color: rgba(255,201,0,0.45); transform: translateY(-2px); }
  .entry time { font-size: 11px; font-weight: 800; letter-spacing: 2.5px; text-transform: uppercase; color: var(--gold); }
  .entry h2 { font-family: var(--font-title); font-weight: 500; font-size: 26px; line-height: 1.2; color: var(--white); margin: 6px 0 8px; }
  .entry p { font-size: 16px; }
  .entry .more { display: inline-block; margin-top: 10px; font-family: var(--font-title); font-size: 14px; font-weight: 500; letter-spacing: 0.6px; color: var(--gold); }
  .empty { padding: 40px 0; color: var(--text-mute); }

  footer { position: relative; z-index: 1; margin-top: 40px; padding: 40px 0 48px; border-top: 1px solid rgba(255,255,255,0.1); background: var(--navy-deep); }
  .footer-inner { max-width: 780px; margin: 0 auto; padding: 0 28px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 20px; }
  .footer-brand img { height: 50px; width: auto; margin-bottom: 12px; display: block; }
  .footer-tagline { font-family: var(--font-title); font-size: 13px; font-weight: 500; letter-spacing: 0.5px; color: var(--gold); }
  .footer-links { font-size: 14px; display: flex; gap: 22px; flex-wrap: wrap; }
  .footer-links a { color: var(--text-mute); transition: color .3s ease; }
  .footer-links a:hover { color: var(--gold); }

  @media (max-width: 640px) {
    body { font-size: 17px; }
    .brandbar img { height: 44px; }
    .crumbs { gap: 14px; font-size: 13px; }
    header { padding: 32px 0 24px; }
    .post-nav a { max-width: 100%; }
  }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;

function page({ title, description, canonical, ogType, jsonLd, extraHead = "", body }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <!-- Generated by scripts/build-blog.mjs from blog/*.md. Edit the Markdown, not this file. -->
    <!-- Rybbit analytics (JS injection per Rybbit support) -->
    <script>
    (function () {
      var el = document.createElement("script");
      el.src = "https://app.rybbit.io/api/script.js";
      el.setAttribute("data-site-id", "22c144de7e6e");
      document.head.appendChild(el);
    })();
    </script>

    <link rel="icon" href="/favicon.ico" sizes="any">
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
    <link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png">
    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
    <link rel="manifest" href="/site.webmanifest">
    <meta name="theme-color" content="#0a1628">

    <title>${esc(title)}</title>
    <meta name="description" content="${esc(description)}">
    <meta name="author" content="Andy Morse">
    <meta name="robots" content="index, follow">
    <link rel="canonical" href="${canonical}">
    <link rel="alternate" type="application/rss+xml" title="Fractional IT Blog" href="${SITE}/blog/feed.xml">

    <meta property="og:type" content="${ogType}">
    <meta property="og:url" content="${canonical}">
    <meta property="og:site_name" content="Fractional IT">
    <meta property="og:title" content="${esc(title)}">
    <meta property="og:description" content="${esc(description)}">
    <meta property="og:image" content="${SITE}/Fractional_IT_social.png">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
${extraHead}
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${esc(title)}">
    <meta name="twitter:description" content="${esc(description)}">
    <meta name="twitter:image" content="${SITE}/Fractional_IT_social.png">

    <script type="application/ld+json">
${JSON.stringify(jsonLd, null, 2).replace(/</g, "\\u003c")}
    </script>

    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Oswald:wght@400;500;600&family=Nunito:ital,wght@0,400;0,600;0,700;0,800;1,400;1,600&display=swap" rel="stylesheet">
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">

  <div class="brandbar">
    <a href="/" aria-label="Fractional IT home">
      <img src="/Fractional_IT_logo-Main.png" alt="Fractional IT">
    </a>
    <nav class="crumbs" aria-label="Site">
      <a href="/blog/">Blog</a>
      <a href="/">fractionalit.io &rarr;</a>
    </nav>
  </div>

${body}

</div>

<footer>
  <div class="footer-inner">
    <div class="footer-brand">
      <a href="/" aria-label="Fractional IT home">
        <img src="/Fractional_IT_logo-Main.png" alt="Fractional IT">
      </a>
      <div class="footer-tagline">Your IT Team. Just Fractional.</div>
    </div>
    <div class="footer-links">
      <a href="/blog/">Blog</a>
      <a href="/blog/feed.xml">RSS</a>
      <a href="/passwords">Password Generator</a>
      <a href="/#contact">Contact</a>
    </div>
  </div>
</footer>
</body>
</html>
`;
}

const CTA = `
  <aside class="cta">
    <h2>Want this handled for you?</h2>
    <p>Fractional IT is a full IT and cybersecurity team for businesses that don't need
    one full-time. White-glove service, from Montana to anywhere.</p>
    <a class="btn" href="/#contact">Get a Free Assessment &rarr;</a>
  </aside>`;

const PUBLISHER = { "@type": "Organization", name: "Fractional IT", url: SITE, logo: { "@type": "ImageObject", url: `${SITE}/favicon-512x512.png` } };
const AUTHOR = { "@type": "Person", name: "Andy Morse", url: `${SITE}/#about` };

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

function writeIfChanged(file, content) {
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === content) return false;
  fs.writeFileSync(file, content);
  return true;
}

function build() {
  if (!fs.existsSync(BLOG_DIR)) fs.mkdirSync(BLOG_DIR);
  const today = todayInMontana();
  const warnings = [];

  // clear previously generated pages, so a deleted or renamed .md disappears
  for (const f of fs.readdirSync(BLOG_DIR)) {
    if (f.endsWith(".html") && fs.readFileSync(path.join(BLOG_DIR, f), "utf8").includes("Generated by scripts/build-blog.mjs")) {
      fs.unlinkSync(path.join(BLOG_DIR, f));
    }
  }

  const posts = [];
  for (const f of fs.readdirSync(BLOG_DIR).sort()) {
    if (!f.toLowerCase().endsWith(".md") || f.toLowerCase() === "readme.md") continue;
    const m = f.match(POST_FILE);
    if (!m) { warnings.push(`skipped ${f}: name must be YYYY-MM-DD.md (e.g. 2026-12-17.md)`); continue; }
    const [y, mo, d] = [m[1], m[2], m[3]].map(Number);
    if (!validDate(y, mo, d)) { warnings.push(`skipped ${f}: ${m[1]}-${m[2]}-${m[3]} is not a real date`); continue; }
    const date = `${m[1]}-${m[2]}-${m[3]}`;
    if (date > today) { warnings.push(`held back ${f}: dated in the future (today is ${today})`); continue; }

    const slug = f.slice(0, -3).toLowerCase();
    const src = fs.readFileSync(path.join(BLOG_DIR, f), "utf8");
    const { html, title, summary } = renderMarkdown(src);
    const titleText = title ? plain(title) : `Notes from ${prettyDate(date)}`;
    const summaryText = summary ? plain(summary) : titleText;
    posts.push({
      file: f, slug, date, html,
      titleHtml: title ? inline(title) : esc(titleText),
      titleText,
      description: clip(summaryText, 158),
      excerpt: clip(summaryText, 260),
      url: `${SITE}/blog/${slug}`,
    });
  }

  posts.sort((a, b) => (a.slug < b.slug ? 1 : -1)); // newest first

  posts.forEach((p, idx) => {
    const newer = posts[idx - 1], older = posts[idx + 1];
    const nav = (newer || older) ? `
  <nav class="post-nav" aria-label="More posts">
    ${older ? `<a class="prev" href="/blog/${older.slug}"><span class="dir">&larr; Older</span>${older.titleHtml}</a>` : ""}
    ${newer ? `<a class="next" href="/blog/${newer.slug}"><span class="dir">Newer &rarr;</span>${newer.titleHtml}</a>` : ""}
  </nav>` : "";

    const body = `
  <article>
    <header>
      <time class="eyebrow" datetime="${p.date}">${prettyDate(p.date)} &middot; Andy Morse</time>
      <h1>${p.titleHtml}</h1>
    </header>
    <div class="post">
${p.html}
    </div>
  </article>
${CTA}
${nav}`;

    fs.writeFileSync(path.join(BLOG_DIR, `${p.slug}.html`), page({
      title: `${p.titleText} | Fractional IT`,
      description: p.description,
      canonical: p.url,
      ogType: "article",
      extraHead: `    <meta property="article:published_time" content="${p.date}">\n    <meta property="article:author" content="Andy Morse">\n`,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "BlogPosting",
        headline: p.titleText.slice(0, 110),
        description: p.description,
        datePublished: p.date,
        dateModified: p.date,
        mainEntityOfPage: p.url,
        url: p.url,
        image: `${SITE}/Fractional_IT_social.png`,
        author: AUTHOR,
        publisher: PUBLISHER,
      },
      body,
    }));
  });

  // ---- blog index
  const list = posts.length
    ? `<ul class="entries">\n${posts.map((p) => `    <li class="entry"><a href="/blog/${p.slug}">
      <time datetime="${p.date}">${prettyDate(p.date)}</time>
      <h2>${p.titleHtml}</h2>
      <p>${esc(p.excerpt)}</p>
      <span class="more">Read more &rarr;</span>
    </a></li>`).join("\n")}\n  </ul>`
    : `<p class="empty">First post coming soon.</p>`;

  fs.writeFileSync(path.join(BLOG_DIR, "index.html"), page({
    title: "Blog | Fractional IT",
    description: "Practical IT and cybersecurity advice for small and mid-sized businesses, from Andy Morse at Fractional IT.",
    canonical: `${SITE}/blog/`,
    ogType: "website",
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "Blog",
      name: "Fractional IT Blog",
      url: `${SITE}/blog/`,
      author: AUTHOR,
      publisher: PUBLISHER,
      blogPost: posts.map((p) => ({ "@type": "BlogPosting", headline: p.titleText.slice(0, 110), url: p.url, datePublished: p.date })),
    },
    body: `
  <header>
    <div class="eyebrow">The Fractional IT Blog</div>
    <h1>Notes from the field</h1>
    <p class="lede">Practical IT and cybersecurity advice for businesses that would rather be
    running their business. Written by Andy Morse.</p>
  </header>

  ${list}
${CTA}`,
  }));

  // ---- RSS
  const rssDate = (iso) => new Date(`${iso}T12:00:00-07:00`).toUTCString();
  const cdata = (s) => `<![CDATA[${s.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
  const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>Fractional IT Blog</title>
  <link>${SITE}/blog/</link>
  <atom:link href="${SITE}/blog/feed.xml" rel="self" type="application/rss+xml"/>
  <description>Practical IT and cybersecurity advice from Fractional IT.</description>
  <language>en-us</language>
${posts.length ? `  <lastBuildDate>${rssDate(posts[0].date)}</lastBuildDate>\n` : ""}${posts.slice(0, 30).map((p) => `  <item>
    <title>${esc(p.titleText)}</title>
    <link>${p.url}</link>
    <guid isPermaLink="true">${p.url}</guid>
    <pubDate>${rssDate(p.date)}</pubDate>
    <description>${cdata(p.html.replace(/(src|href)="\/(?!\/)/g, `$1="${SITE}/`).replace(/(src|href)="(?![a-z]+:|\/|#)/gi, `$1="${SITE}/blog/`))}</description>
  </item>`).join("\n")}
</channel>
</rss>
`;
  writeIfChanged(path.join(BLOG_DIR, "feed.xml"), rss);

  // ---- sitemap
  const fileDate = (f) => {
    try { return fs.statSync(path.join(ROOT, f)).mtime.toISOString().slice(0, 10); } catch { return today; }
  };
  const urls = [
    ...STATIC_PAGES.map((p) => ({ loc: SITE + p.loc, lastmod: null, changefreq: p.changefreq, priority: p.priority })),
    // the blog index only goes in once there is something on it
    ...(posts.length ? [{ loc: `${SITE}/blog/`, lastmod: posts[0].date, changefreq: "weekly", priority: "0.8" }] : []),
    ...posts.map((p) => ({ loc: p.url, lastmod: p.date, changefreq: "yearly", priority: "0.7" })),
  ];
  // keep existing lastmod for static pages (git checkouts reset mtimes, so don't trust them)
  const existing = fs.existsSync(path.join(ROOT, "sitemap.xml")) ? fs.readFileSync(path.join(ROOT, "sitemap.xml"), "utf8") : "";
  for (const u of urls) {
    if (u.lastmod) continue;
    const m = existing.match(new RegExp(`<loc>${u.loc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</loc>\\s*<lastmod>([^<]+)</lastmod>`));
    u.lastmod = m ? m[1] : fileDate(STATIC_PAGES.find((p) => SITE + p.loc === u.loc)?.file ?? "");
  }
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url>
    <loc>${u.loc}</loc>
    <lastmod>${u.lastmod}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`).join("\n")}
</urlset>
`;
  writeIfChanged(path.join(ROOT, "sitemap.xml"), sitemap);

  for (const w of warnings) console.warn(`blog: WARNING ${w}`);
  console.log(`blog: built ${posts.length} post${posts.length === 1 ? "" : "s"} (today in Montana: ${today})`);
  for (const p of posts) console.log(`  /blog/${p.slug}  ${p.titleText}`);
}

build();
