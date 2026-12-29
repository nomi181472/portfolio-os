import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const cwd = process.cwd();
const majorNode = Number(process.versions.node.split('.')[0]);

if (majorNode < 22) {
  console.warn(
    `Warning: Node ${process.versions.node} detected, but better-sqlite3@13.x requires Node >=22.\n` +
      'SQLite-backed tests (repository-layer, sqlite-fts-retrieval) may crash with a native access violation on Node <22.\n'
  );
}

const testsDir = resolve(cwd, 'tests');
const testFiles = readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => join(testsDir, name));

if (testFiles.length === 0) {
  console.error(`No *.test.ts files found in ${testsDir}`);
  process.exit(1);
}

const tsxCli = resolve(cwd, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const existingNodeOptions = process.env.NODE_OPTIONS?.trim();
const nodeOptions = existingNodeOptions
  ? `${existingNodeOptions} --conditions=react-server`
  : '--conditions=react-server';

const result = spawnSync(process.execPath, [tsxCli, '--test', ...testFiles], {
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
  },
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
