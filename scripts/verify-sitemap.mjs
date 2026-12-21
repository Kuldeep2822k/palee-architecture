#!/usr/bin/env node
/**
 * Fail the build when the sitemap and the Markdown page set disagree.
 *
 * VitePress only emits a sitemap when `sitemap.hostname` is configured; a
 * silently missing sitemap is the failure this pins. Count parity catches both
 * a dropped page and a page added without being rendered.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const sitemapPath = path.join(root, '.vitepress', 'dist', 'sitemap.xml');

function pages(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.vitepress' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) pages(full, out);
    else if (entry.name.endsWith('.md') && entry.name !== 'README.md') out.push(full);
  }
  return out;
}

if (!fs.existsSync(sitemapPath)) {
  console.error('sitemap: .vitepress/dist/sitemap.xml is missing; configure sitemap.hostname');
  process.exit(1);
}

const sitemap = fs.readFileSync(sitemapPath, 'utf8');
const entries = (sitemap.match(/<loc>/g) ?? []).length;
const sources = pages(root).length;
if (entries !== sources) {
  console.error(`sitemap: ${entries} entries for ${sources} Markdown pages`);
  process.exit(1);
}
console.log(`sitemap: ${entries} entries for ${sources} pages`);
