'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const version = '3.44.6';
const revision = 'ee80f08bbf97172ec030b8751ceab557177a34a6';
const windows = process.platform === 'win32';
const binary = windows ? 'flutter.bat' : 'flutter';
const root = path.resolve(__dirname, '..');
const mobile = path.resolve(__dirname, '../mobile');

for (const key of ['PUB_CACHE', 'GRADLE_USER_HOME']) {
  if (process.env[key] && !path.isAbsolute(process.env[key])) {
    process.env[key] = path.resolve(root, process.env[key]);
  }
}

function run(command, args, { capture = false, cwd = mobile } = {}) {
  const batch = windows && command.endsWith('.bat');
  const result = batch
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${command}" ${args.join(' ')}"`],
        { cwd, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', windowsVerbatimArguments: true })
    : spawnSync(command, args, { cwd, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
  if (result.error || result.status !== 0) {
    if (capture) return null;
    throw new Error(command + ' exited with ' + (result.status ?? result.error?.code ?? 'an error'));
  }
  return capture ? result.stdout : '';
}

function installed() {
  const candidates = [
    ...(process.env.FLUTTER_ROOT ? [path.join(process.env.FLUTTER_ROOT, 'bin', binary)] : []),
    ...String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, binary)),
    path.join(os.homedir(), '.homebrew', 'bin', binary),
  ];
  for (const executable of candidates) {
    if (!fs.existsSync(executable)) continue;
    const info = run(executable, ['--version', '--machine'], { capture: true });
    try {
      if (JSON.parse(info)?.frameworkRevision === revision) return executable;
    } catch {}
  }
  return null;
}

function checkout() {
  const dir = path.join(mobile, '.dart_tool', 'sysmon-flutter');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    run('git', ['clone', '--quiet', '--depth', '1', '--branch', version, 'https://github.com/flutter/flutter.git', dir]);
  }
  const actual = run('git', ['rev-parse', 'HEAD'], { cwd: dir, capture: true })?.trim();
  if (actual !== revision) throw new Error('Flutter SDK revision does not match ' + version);
  return path.join(dir, 'bin', binary);
}

try {
  const args = process.argv.slice(2);
  if (windows && args.some(arg => !/^[a-z0-9_.=-]+$/i.test(arg))) throw new Error('Invalid Flutter command argument');
  run(installed() || checkout(), args);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
