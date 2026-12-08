#!/usr/bin/env node
import fs from 'node:fs';
import { execSync } from 'node:child_process';

const data = JSON.parse(fs.readFileSync('modules_output.json', 'utf8'));
const { modules, snapshotData } = data;
const GIT_SHA = process.env.GIT_SHA || execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
const REPO_NAME = 'The_Perfect_Swarm';

function sqlEscape(str) {
  return String(str).replace(/'/g, "''");
}

function jsonEscape(obj) {
  return JSON.stringify(obj).replace(/'/g, "''");
}

// Read the architecture map markdown for summary_markdown
const archMap = fs.existsSync('docs/ARCHITECTURE_MAP.md') ? fs.readFileSync('docs/ARCHITECTURE_MAP.md', 'utf8') : '';

const snapshotSql = [
  `-- Snapshot upsert`,
  `DELETE FROM repo_architecture_snapshots WHERE repo_name = '${sqlEscape(REPO_NAME)}' AND git_sha = '${sqlEscape(GIT_SHA)}';`,
  `INSERT INTO repo_architecture_snapshots (repo_name, git_sha, summary_markdown, topology_json, contracts_json, invariants_json) VALUES ('${sqlEscape(REPO_NAME)}', '${sqlEscape(GIT_SHA)}', \$arch\$${sqlEscape(archMap)}\$arch\$, '${jsonEscape(snapshotData)}'::jsonb, '{}'::jsonb, '{}'::jsonb);`,
  '',
].join('\n');

// Module SQL - delete stale + insert all
const moduleSql = [
  `-- Module upsert: delete stale rows for this repo/git_sha`,
  `DELETE FROM repo_architecture_modules WHERE repo_name = '${sqlEscape(REPO_NAME)}' AND git_sha = '${sqlEscape(GIT_SHA)}';`,
  '',
  `-- Insert ${modules.length} modules`,
];

// Batch inserts in groups of 25
const BATCH = 25;
for (let i = 0; i < modules.length; i += BATCH) {
  const batch = modules.slice(i, i + BATCH);
  const values = batch.map(m => {
    const syms = jsonEscape(m.exported_symbols);
    return `('${sqlEscape(REPO_NAME)}', '${sqlEscape(m.module_path)}', '${sqlEscape(m.module_type)}', '${syms}'::jsonb, '', '${sqlEscape(GIT_SHA)}')`;
  }).join(',\n  ');
  moduleSql.push(`INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES\n  ${values};`);
  moduleSql.push('');
}

fs.writeFileSync('upsert_architecture.sql', [snapshotSql, moduleSql.join('\n')].join('\n'));
console.log(`Generated SQL with ${modules.length} modules in ${Math.ceil(modules.length / BATCH)} batches`);
