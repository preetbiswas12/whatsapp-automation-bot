import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

// Guard against the "fabricated design token" class of bug — the cause of white-on-white boxes.
//
// A declaration like `background: var(--bg-input, #fff)` reads as if it belongs to the theme, but
// if `--bg-input` is never declared anywhere the fallback wins in *every* theme: the literal #fff
// stays white in dark mode while the paired `color: var(--text-primary)` resolves to #f9fafb —
// white text on a white box. A fallback-less `var(--bg-secondary)` is no better: with no fallback
// the whole declaration is invalid at computed-value time, so the fill silently renders as
// `transparent` instead of the intended colour.
//
// So every `var(--x)` must resolve to a `--x:` declaration in some stylesheet or inline style
// object. Fallbacks are not a safety net — they hide the missing token behind a colour that
// ignores the active theme — so this test flags the reference regardless of whether one is given.

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

/** Stylesheets plus the .ts/.tsx files that carry inline `style` objects. */
const SOURCE_FILE = /\.(css|tsx?)$/;
/** Tests are scanned for neither definitions nor usages: they assert on markup and are not shipped. */
const TEST_FILE = /\.test\.tsx?$/;
/** `--name:` at the start of a line (a CSS declaration). Anchored so `.a--b:hover` can't match. */
const CSS_DECLARATION = /^\s*(--[A-Za-z0-9_-]+)\s*:/gm;
/** `'--name':` / `"--name":` — an object-literal key in an inline style. Keys starting with `--`
 *  are never valid identifiers, so prettier always keeps them quoted. */
const OBJECT_DECLARATION = /['"](--[A-Za-z0-9_-]+)['"]\s*:/g;
/** `var(--name` … including nested `var(outer, var(inner))`, which both tokens must satisfy. */
const VAR_REFERENCE = /var\(\s*(--[A-Za-z0-9_-]+)/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) out.push(path);
  }
  return out;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

const files = walk(SRC_DIR);

/** Every token declared anywhere, so a reference can be satisfied by any file in the theme. */
const declared = new Set<string>();
for (const file of files) {
  const source = stripComments(readFileSync(file, 'utf8'));
  const declarations = file.endsWith('.css') ? CSS_DECLARATION : OBJECT_DECLARATION;
  for (const match of source.matchAll(declarations)) declared.add(match[1]);
}

/** Distinct `var(--x)` references, keyed by the file that makes them. */
const references = new Map<string, string[]>();
for (const file of files) {
  const source = stripComments(readFileSync(file, 'utf8'));
  const tokens = [...new Set([...source.matchAll(VAR_REFERENCE)].map(m => m[1]))];
  if (tokens.length > 0) references.set(file, tokens);
}

test('the token scanner actually finds declarations and var() references', () => {
  // Without these the real test below would pass vacuously if the scanning silently broke.
  for (const known of ['--bg-white', '--bg-light', '--text-primary', '--border']) {
    assert.ok(declared.has(known), `expected the theme to declare ${known}`);
  }
  assert.ok(declared.size >= 30, `only ${declared.size} declarations found — scanner looks broken`);
  assert.ok(
    references.size >= 10,
    `only ${references.size} files reference var() — scanner looks broken`,
  );
});

test('every var(--token) resolves to a declared design token', () => {
  const orphans: string[] = [];
  for (const [file, tokens] of references) {
    for (const token of tokens) {
      if (!declared.has(token)) orphans.push(`${relative(SRC_DIR, file)} -> ${token}`);
    }
  }
  assert.deepEqual(
    orphans,
    [],
    `${orphans.length} var() reference(s) to a token the design system never declares. The ` +
      `fallback (if any) is a literal that ignores the active theme, so dark mode renders e.g. ` +
      `white text on a white box; without a fallback the whole declaration is dropped and the ` +
      `element renders transparent. Declare the token in App.css, or use a token that exists ` +
      `(--bg-white for input fills, --bg-card for surfaces, --bg-light for code blocks):\n  ` +
      orphans.join('\n  '),
  );
});
