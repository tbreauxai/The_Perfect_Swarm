#!/usr/bin/env node
/**
 * Extract module inventory from the repository for Supabase upsert.
 * Mirrors the architecture map generator's categorization logic.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function readText(relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return '';
  return fs.readFileSync(full, 'utf8');
}

function walkFiles(dirRel, options = {}) {
  const { excludeDirs = new Set(), includeExts = new Set(['.ts', '.tsx', '.js', '.mjs']) } = options;
  const start = path.join(ROOT, dirRel);
  if (!fs.existsSync(start)) return [];
  const results = [];

  function visit(current) {
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = toPosix(path.relative(ROOT, full));
      if (entry.isDirectory()) {
        if (excludeDirs.has(entry.name) || excludeDirs.has(rel)) continue;
        visit(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name);
        if (!includeExts.has(ext)) continue;
        if (/\.(test|spec|bench)\.[cm]?[jt]sx?$/i.test(entry.name)) continue;
        results.push(rel);
      }
    }
  }

  visit(start);
  return results.sort((a, b) => a.localeCompare(b));
}

function extractExports(content) {
  const functions = new Set();
  const classes = new Set();
  const constants = new Set();
  const types = new Set();
  const reexports = new Set();

  const fnRe = /^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm;
  const clsRe = /^\s*export\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm;
  const constRe = /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm;
  const typeRe = /^\s*export\s+(?:type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm;
  const reexpRe = /^\s*export\s+\*\s+from\s+['"]([^'"]+)['"]/gm;

  let m;
  while ((m = fnRe.exec(content)) !== null) functions.add(m[1]);
  while ((m = clsRe.exec(content)) !== null) classes.add(m[1]);
  while ((m = constRe.exec(content)) !== null) constants.add(m[1]);
  while ((m = typeRe.exec(content)) !== null) types.add(m[1]);
  while ((m = reexpRe.exec(content)) !== null) reexports.add(m[1]);

  const all = [...functions, ...classes, ...constants, ...types, ...reexports].sort();
  return all;
}

function categorizeModule(relPath) {
  // Categorize based on directory
  const lower = relPath.toLowerCase();
  if (lower.includes('/server/')) return 'server';
  if (lower.includes('/engine/')) return 'engine';
  if (lower.includes('/tools/')) return 'tools';
  if (lower.includes('/providers/')) return 'providers';
  if (lower.includes('/memory/')) return 'memory';
  if (lower.includes('/morning/')) return 'morning';
  if (lower.includes('/contract/')) return 'contract';
  if (lower.includes('/route/')) return 'route';
  if (lower.includes('/config/')) return 'config';
  // Root-level swarm files
  if (relPath.startsWith('src/swarm/') && !relPath.includes('/')) return 'server';
  if (relPath === 'server.ts' || relPath === 'swarm.ts') return 'server';
  if (relPath === 'package.json' || relPath === 'render.yaml' || relPath === 'tsconfig.json') return 'config';
  return 'server';
}

function main() {
  const allSrcFiles = walkFiles('src', { excludeDirs: new Set(['__repro__', 'node_modules']) });
  const rootFiles = ['server.ts', 'swarm.ts', 'package.json', 'render.yaml', 'tsconfig.json']
    .filter((f) => fs.existsSync(path.join(ROOT, f)));

  const modules = [];

  for (const rel of allSrcFiles) {
    const content = readText(rel);
    const stats = fs.statSync(path.join(ROOT, rel));
    const exportedSymbols = extractExports(content);
    const lineCount = content.split('\n').length;
    const moduleType = categorizeModule(rel);

    modules.push({
      module_path: rel,
      module_type: moduleType,
      exported_symbols: exportedSymbols,
      file_size_bytes: stats.size,
      line_count: lineCount,
    });
  }

  // Add root files
  for (const rel of rootFiles) {
    const content = readText(rel);
    const stats = fs.statSync(path.join(ROOT, rel));
    const exportedSymbols = extractExports(content);
    const lineCount = content.split('\n').length;
    const moduleType = categorizeModule(rel);

    modules.push({
      module_path: rel,
      module_type: moduleType,
      exported_symbols: exportedSymbols,
      file_size_bytes: stats.size,
      line_count: lineCount,
    });
  }

  modules.sort((a, b) => a.module_path.localeCompare(b.module_path));

  const snapshotData = {
    generated_at: new Date().toISOString(),
    source_footprint: allSrcFiles.length,
    root_files: rootFiles,
    module_count: modules.length,
    categories: {},
  };

  for (const m of modules) {
    snapshotData.categories[m.module_type] = (snapshotData.categories[m.module_type] || 0) + 1;
  }

  console.log(JSON.stringify({ modules, snapshotData }, null, 2));
}

main();
