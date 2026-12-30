import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import postcss from 'postcss';

const [repoRootArg, outDirArg] = process.argv.slice(2);
if (!repoRootArg || !outDirArg) {
  console.error('Usage: node build.mjs <repoRoot> <outDir>');
  process.exit(1);
}
const repoRoot = path.resolve(repoRootArg);
const outDir = path.resolve(outDirArg);
const homeDir = path.join(repoRoot, 'apps/home');
const uiDir = path.join(repoRoot, 'packages/redline-ui/src');
const legacyDir = path.join(homeDir, 'legacy');
const htmlSrc = fs.readFileSync(path.join(homeDir, 'index.html'), 'utf8');

fs.mkdirSync(outDir, { recursive: true });

const stubs = {
  'waves.js': `export const WAVE_PATH = '';
export const WAVE_LAYERS = [];
export function waveLayerTop() { return '0%'; }
export function wavesMarkup() { return ''; }
export function syncWaves() {}
export function createWaves() { return document.createElement('div'); }
`,
  'red-lines.js': `export function layoutLines() { return []; }
export class RedLines extends HTMLElement { connectedCallback() { this.setAttribute('aria-hidden', 'true'); } }
export function defineRedLines() {}
`,
  'splash.js': `export function showSplash() { return { ready() {}, hide() {}, remove() {} }; }
`,
};

function stripQuery(spec) {
  return spec.split('?')[0];
}
function uiFile(spec) {
  const clean = stripQuery(spec);
  const m = /^\/ui\/([^/]+)$/.exec(clean);
  return m ? m[1] : null;
}

const allScripts = [];
const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
let sm;
while ((sm = scriptRe.exec(htmlSrc))) {
  const attrs = sm[1];
  const body = sm[2];
  if (!/\btype\s*=\s*["']module["']/i.test(attrs)) continue;
  const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
  allScripts.push({ src: srcMatch ? srcMatch[1] : null, body });
}

function resolveImport(spec) {
  const clean = stripQuery(spec);
  if (clean.startsWith('/ui/')) {
    const name = clean.slice(4);
    if (stubs[name]) return { namespace: 'stub', path: name };
    return { path: path.join(uiDir, name) };
  }
  if (clean.startsWith('./')) {
    const name = clean.slice(2);
    if (name === 'home.js') return { path: path.join(homeDir, 'home.js') };
    if (name === 'hls.light.min.js') return { path: path.join(homeDir, name) };
    return { path: path.join(homeDir, name) };
  }
  return null;
}

const virtual = {};
let vIndex = 0;
function addVirtual(code) {
  const key = 'v' + (vIndex++);
  virtual[key] = code;
  return key;
}

const configKey = addVirtual('window.__LG_HAS = ' + JSON.stringify([]) + ';');

function rewriteInline(body) {
  const imports = [];
  let code = body.replace(/\bimport\s+([^;\n]+?)\s+from\s+(["'])([^"']+)\2\s*;?/g, (full, pre, q, spec) => {
    const r = resolveImport(spec);
    if (!r) return full;
    imports.push('import ' + pre + ' from ' + JSON.stringify(r.namespace ? r.namespace + ':' + r.path : r.path) + ';');
    return '';
  });
  if (/\bawait\b/.test(code)) code = '(async function () {\n' + code + '\n})();\n';
  // Ошибка в одном блоке не должна останавливать остальные (в бандле они идут подряд)
  return imports.join('\n') + '\ntry {\n' + code + '\n} catch (e) { window.onerror(String(e), "", 0, 0, e); }\n';
}

const entryImports = ['import "' + configKey + '";', 'import ' + JSON.stringify(path.join(legacyDir, 'polyfills.js')) + ';'];
for (const s of allScripts) {
  if (s.src) {
    const r = resolveImport(s.src);
    if (!r) continue;
    const spec = r.namespace ? r.namespace + ':' + r.path : r.path;
    entryImports.push('import ' + JSON.stringify(spec) + ';');
  } else {
    const key = addVirtual(rewriteInline(s.body));
    entryImports.push('import "' + key + '";');
  }
}

const legacyPlugin = {
  name: 'redline-legacy',
  setup(b) {
    b.onResolve({ filter: /^v\d+$/ }, (args) => ({ namespace: 'v', path: args.path }));
    b.onLoad({ filter: /.*/, namespace: 'v' }, (args) => ({ contents: virtual[args.path], loader: 'js', resolveDir: repoRoot }));
    b.onResolve({ filter: /^stub:/ }, (args) => ({ namespace: 'stub', path: args.path.slice(5) }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: stubs[args.path] || '', loader: 'js' }));
    b.onResolve({ filter: /^\/ui\// }, (args) => {
      const r = resolveImport(args.path);
      if (!r) return null;
      return r.namespace ? { namespace: r.namespace, path: r.path } : { path: r.path };
    });
  },
};

console.error('[legacy] esbuild pass 1 start');
const result = await build({
  stdin: { contents: entryImports.join('\n') + '\n', resolveDir: legacyDir, loader: 'js' },
  bundle: true,
  format: 'iife',
  target: 'safari10',
  supported: { 'const-and-let': true },
  platform: 'browser',
  write: false,
  plugins: [legacyPlugin],
  logLevel: 'warning',
});
fs.writeFileSync(path.join(outDir, 'legacy.js'), result.outputFiles[0].text);

function splitArgs(v) {
  const parts = [];
  let cur = '', depth = 0;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    if (/\s/.test(c) && depth === 0) {
      if (cur) { parts.push(cur); cur = ''; }
    } else cur += c;
  }
  if (cur) parts.push(cur);
  return parts;
}
function splitSelectors(s) {
  const parts = [];
  let cur = '', depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    if (c === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
function matchParen(s, start) {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}
function extractLength(s) {
  const m = /^([+-]?\d*\.?\d+)(px|rem|em|vh|vw|vmin|vmax|%|pt|cm|mm)$/.exec(s.trim());
  if (!m) return null;
  const n = parseFloat(m[1]);
  const u = m[2];
  const mult = { px: 1, rem: 16, em: 16, pt: 1.333, cm: 37.8, mm: 3.78, vh: 7.68, vw: 10.24, vmin: 7.68, vmax: 10.24, '%': 0 }[u];
  return { raw: m[0], px: n * mult };
}
function downlevelMath(v) {
  return v.replace(/\b(clamp|min|max)\(/g, (full, fn, off, str) => {
    const open = off + full.length - 1;
    const close = matchParen(str, open);
    if (close < 0) return full;
    const inner = downlevelMath(str.slice(open + 1, close));
    const args = splitArgs(inner);
    const lengths = args.map(extractLength).filter(Boolean);
    let chosen = lengths.length ? lengths[0].raw : 'auto';
    if (fn === 'clamp' && lengths.length > 1) chosen = lengths[1].raw;
    else if (fn === 'min' && lengths.length) chosen = lengths.slice().sort((a, b) => a.px - b.px)[0].raw;
    else if (fn === 'max' && lengths.length) chosen = lengths.slice().sort((a, b) => b.px - a.px)[0].raw;
    return chosen;
  });
}
function colorToRgba(color, alpha) {
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color);
  if (m) {
    let h = m[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    return 'rgba(' + parseInt(h.slice(0, 2), 16) + ', ' + parseInt(h.slice(2, 4), 16) + ', ' + parseInt(h.slice(4, 6), 16) + ', ' + alpha + ')';
  }
  m = /^rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/.exec(color);
  if (m) return 'rgba(' + m[1] + ', ' + m[2] + ', ' + m[3] + ', ' + alpha + ')';
  if (color === 'transparent') return 'rgba(0, 0, 0, 0)';
  if (color === 'white') return 'rgba(255, 255, 255, ' + alpha + ')';
  if (color === 'black') return 'rgba(0, 0, 0, ' + alpha + ')';
  return 'rgba(255, 255, 255, ' + alpha + ')';
}
function downlevelColorMix(v) {
  return v.replace(/color-mix\(/g, (full, off, str) => {
    const open = off + full.length - 1;
    const close = matchParen(str, open);
    if (close < 0) return full;
    const inner = str.slice(open + 1, close);
    const parts = splitArgs(inner);
    let color = '#ffffff', alpha = '1';
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const cm = /(?:var\([^,]+,\s*([^)]+)\)|(#[0-9a-f]{3,8}|rgba?\([^)]*\)|transparent|white|black))/i.exec(p);
      if (cm) {
        color = cm[1] || cm[2] || '#ffffff';
        const pm = /(\d+(?:\.\d+)?)%/.exec(p);
        if (pm) alpha = String(parseFloat(pm[1]) / 100);
        break;
      }
    }
    return colorToRgba(color.replace(/^['"]|['"]$/g, ''), alpha);
  });
}
function downlevelValue(v) {
  v = v.replace(/env\([^)]*\)/g, '0px');
  v = downlevelMath(v);
  v = downlevelColorMix(v);
  v = v.replace(/(\d+(?:\.\d+)?)cqw/g, '$1vw');
  v = v.replace(/(\d+(?:\.\d+)?)(dvh|svh|lvh)/g, '$1vh');
  v = v.replace(/rgba?\(\s*var\((--[\w-]+)\)\s*\/\s*([\d.]+)\s*\)/g, 'rgba(var($1), $2)');
  v = v.replace(/rgba?\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\/\s*([\d.]+)\s*\)/g, 'rgba($1, $2, $3, $4)');
  return v;
}

const hasRules = [];
let hasIndex = 0;

function transformSelector(sel) {
  let out = '';
  let i = 0;
  while (i < sel.length) {
    if (sel.slice(i, i + 8) === ':not(:has' && sel[i + 9] === '(') {
      const innerOpen = i + 9;
      const innerClose = matchParen(sel, innerOpen);
      if (innerClose >= 0 && sel.slice(innerClose + 1, innerClose + 2) === ')') {
        const cond = sel.slice(innerOpen + 1, innerClose);
        const cls = 'lg-nh' + (hasIndex++);
        hasRules.push({ cls, base: out.trim() || 'html', cond, neg: true });
        out += '.' + cls;
        i = innerClose + 2;
        continue;
      }
    }
    if (sel.slice(i, i + 5) === ':has(') {
      const close = matchParen(sel, i + 4);
      if (close >= 0) {
        const cond = sel.slice(i + 5, close);
        const cls = 'lg-h' + (hasIndex++);
        hasRules.push({ cls, base: out.trim() || 'html', cond, neg: false });
        out += '.' + cls;
        i = close + 1;
        continue;
      }
    }
    out += sel[i++];
  }
  return out;
}

const downlevelPlugin = () => ({
  postcssPlugin: 'redline-ios10',
  Once(root) {
    root.walkComments((c) => c.remove());
    root.walkAtRules('container', (a) => a.remove());
    root.walkRules((rule) => {
      const sels = [];
      const raw = splitSelectors(rule.selector);
      for (let i = 0; i < raw.length; i++) {
        let s = raw[i];
        if (s.indexOf(':focus-visible') >= 0) continue;
        if (s.indexOf(':has(') >= 0) s = transformSelector(s);
        if (s) sels.push(s);
      }
      if (!sels.length) { rule.remove(); return; }
      rule.selector = sels.join(', ');
    });
    root.walkDecls((decl) => {
      const prop = decl.prop.toLowerCase();
      const val = downlevelValue(decl.value);
      if (prop === '--rl-red-500-rgb' || /^--[\w-]+-rgb$/.test(prop)) {
        if (/^\d+\s+\d+\s+\d+$/.test(val.trim())) decl.value = val.trim().replace(/\s+/g, ', ');
        return;
      }
      if (prop === 'aspect-ratio' || prop === '-webkit-aspect-ratio' || prop === 'container-type' || prop === 'container-name') {
        decl.remove();
        return;
      }
      if (prop === 'gap' || prop === 'row-gap' || prop === 'column-gap') {
        const parts = splitArgs(val);
        const r = prop === 'column-gap' ? null : (parts[0] || '0px');
        const c = prop === 'row-gap' ? null : (parts.length > 1 ? parts[1] : parts[0] || '0px');
        const gp = prop === 'gap' ? 'grid-gap' : 'grid-' + prop;
        const node = decl.cloneBefore({ prop: gp, value: val });
        const before = decl;
        if (r) before.cloneBefore({ prop: '--lg-r', value: r });
        if (c) before.cloneBefore({ prop: '--lg-c', value: c });
        decl.remove();
        return;
      }
      if (prop === 'inset') {
        const p = splitArgs(val);
        const sides = p.length === 1 ? [p[0], p[0], p[0], p[0]]
          : p.length === 2 ? [p[0], p[1], p[0], p[1]]
            : p.length === 3 ? [p[0], p[1], p[2], p[1]] : [p[0], p[1], p[2], p[3]];
        ['top', 'right', 'bottom', 'left'].forEach((side, idx) => {
          decl.cloneBefore({ prop: side, value: sides[idx] });
        });
        decl.remove();
        return;
      }
      if (prop === 'place-items' || prop === 'place-content' || prop === 'place-self') {
        const p = splitArgs(val);
        const a = p[0] || 'auto', b = p.length > 1 ? p[1] : a;
        const map = { 'place-items': ['align-items', 'justify-items'], 'place-content': ['align-content', 'justify-content'], 'place-self': ['align-self', 'justify-self'] };
        decl.cloneBefore({ prop: map[prop][0], value: a });
        decl.cloneBefore({ prop: map[prop][1], value: b });
        decl.remove();
        return;
      }
      if (prop === 'backdrop-filter') {
        const hasWebkit = decl.parent.nodes.some((n) => n.type === 'decl' && n.prop.toLowerCase() === '-webkit-backdrop-filter');
        if (!hasWebkit) decl.cloneBefore({ prop: '-webkit-backdrop-filter', value: val });
      }
      if (prop === 'position' && /^sticky$/.test(val)) {
        decl.cloneBefore({ prop, value: '-webkit-sticky' });
        return;
      }
      decl.value = val;
    });
  },
});

function inlineCssImports(css, baseDir) {
  return css.replace(/@import\s+(?:url\()?["']([^"']+)["']\)?\s*;/gi, (full, spec) => {
    const clean = spec.split('?')[0];
    const target = clean.startsWith('/ui/') ? path.join(uiDir, clean.slice(4)) : path.resolve(baseDir, clean);
    if (!fs.existsSync(target)) return '';
    return inlineCssImports(fs.readFileSync(target, 'utf8'), path.dirname(target));
  });
}

const cssLinks = [];
const linkRe = /<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi;
let lm;
while ((lm = linkRe.exec(htmlSrc))) {
  const tag = lm[0];
  const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag);
  if (!href) continue;
  const clean = href[1].split('?')[0];
  const target = clean.startsWith('/ui/') ? path.join(uiDir, clean.slice(4))
    : clean.startsWith('./') ? path.join(homeDir, clean.slice(2)) : null;
  if (target && fs.existsSync(target)) cssLinks.push(inlineCssImports(fs.readFileSync(target, 'utf8'), path.dirname(target)));
}
const overridePath = path.join(legacyDir, 'legacy.css');
if (fs.existsSync(overridePath)) cssLinks.push(fs.readFileSync(overridePath, 'utf8'));

console.error('[legacy] css start');
const processed = await postcss([downlevelPlugin()]).process('*{--lg-r:0px;--lg-c:0px}\n' + cssLinks.join('\n'), { from: undefined });
let outCss = processed.css;
outCss = '*{--lg-r:0px;--lg-c:0px}\n' + outCss.replace(/^\*\{--lg-r:0px;--lg-c:0px\}\s*/, '');
// iPad в альбомной ориентации (1024) получает раскладку «всё на одном экране», как на компьютере
const wide = (t) => t.replace(/min-width:\s*1100px/g, 'min-width: 1000px').replace(/max-width:\s*1099px/g, 'max-width: 999px');
fs.writeFileSync(path.join(outDir, 'legacy.css'), wide(outCss));

virtual[configKey] = 'window.__LG_HAS = ' + JSON.stringify(hasRules) + ';';
console.error('[legacy] esbuild pass 2 start');
const finalResult = await build({
  stdin: { contents: entryImports.join('\n') + '\n', resolveDir: legacyDir, loader: 'js' },
  bundle: true,
  format: 'iife',
  target: 'safari10',
  supported: { 'const-and-let': true },
  platform: 'browser',
  write: false,
  plugins: [legacyPlugin],
  logLevel: 'warning',
});
fs.writeFileSync(path.join(outDir, 'legacy.js'), wide(finalResult.outputFiles[0].text));

for (const f of fs.readdirSync(path.join(uiDir, 'fonts'))) {
  if (/\.woff2?$|\.ttf$/.test(f)) fs.copyFileSync(path.join(uiDir, 'fonts', f), path.join(outDir, f));
}

let linkCount = 0;
let outHtml = htmlSrc.replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi, () =>
  (linkCount++ === 0 ? '<link rel="stylesheet" href="/legacy/legacy.css">' : ''));
outHtml = outHtml.replace(/<div class="splash-overlay" id="splashBoot"[^>]*><div[^>]*><\/div><\/div>/, '');
outHtml = outHtml.replace(/<script\b[^>]*type=["']module["'][^>]*>[\s\S]*?<\/script>/gi, '');
outHtml = outHtml.replace(/<\/body>/i, '  <script src="/legacy/legacy.js"></script>\n</body>');
// Ошибка на старом Safari не должна выглядеть как пустой экран: показываем её текст
outHtml = outHtml.replace('<head>', '<head><script>window.onerror=function(m,u,l,c){var d=document.createElement("div");d.textContent="Ошибка: "+m+" ("+l+":"+c+")";d.style.cssText="position:fixed;left:8px;right:8px;top:8px;z-index:99999;padding:12px;background:#C4001D;color:#fff;font:14px sans-serif";try{var x=new XMLHttpRequest();x.open(\"POST\",\"/api/client-error\");x.setRequestHeader(\"Content-Type\",\"text/plain\");x.send(String(m)+\" @\"+l+\":\"+c+\" \"+navigator.userAgent)}catch(e){}d.onclick=function(){d.parentNode.removeChild(d)};(document.body||document.documentElement).appendChild(d)};</script>');
fs.writeFileSync(path.join(outDir, 'index.html'), outHtml);

console.log('legacy build: ' + outDir + ' (' + hasRules.length + ' :has rules)');
