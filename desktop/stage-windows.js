const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

function configuredDirectory(name, requiredFile) {
  const directory = process.env[name];
  if (!directory || !path.isAbsolute(directory) || !fs.existsSync(path.join(directory, requiredFile))) {
    throw new Error(`请将 ${name} 指向含 ${requiredFile} 的绝对路径`);
  }
  return fs.realpathSync(directory);
}

function copyTrackedBackend(destination) {
  const tracked = execFileSync('git', ['ls-files', '-z', '--',
    'server', 'assets', 'lib/split-reply.js', 'package.json', 'package-lock.json'], {
    cwd: root,
    encoding: 'utf8',
  }).split('\0').filter(Boolean);
  for (const relative of tracked) {
    if (relative.split('/').some(segment => /^(?:\.env(?:\.|$)|data$|\.data$)/i.test(segment))) continue;
    const source = path.join(root, relative);
    if (!fs.lstatSync(source).isFile()) throw new Error(`无法打包非普通源文件：${relative}`);
    const target = path.join(destination, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  fs.copyFileSync(path.join(__dirname, 'backend-entry.js'), path.join(destination, 'backend-entry.js'));
}

function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请在 Windows x64 上构建');
  const node = configuredDirectory('BLUEBIRD_PACKAGE_NODE', 'node.exe');
  const office = configuredDirectory('BLUEBIRD_PACKAGE_OFFICE', 'program/soffice.com');
  const fonts = configuredDirectory('BLUEBIRD_PACKAGE_FONTS', '.');
  const notices = configuredDirectory('BLUEBIRD_PACKAGE_NOTICES', '.');
  const scratch = path.resolve(process.env.BLUEBIRD_PACKAGE_SCRATCH || os.tmpdir());
  const output = path.resolve(process.env.BLUEBIRD_PACKAGE_OUTPUT || path.join(__dirname, 'release'));
  fs.mkdirSync(scratch, { recursive: true });
  const stage = fs.mkdtempSync(path.join(scratch, 'bluebird-package-'));
  const backend = path.join(stage, 'backend');
  try {
    const webEnv = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => !/^EXPO_PUBLIC_/i.test(name)));
    execFileSync(process.execPath, [path.join(__dirname, 'build-web.js')], {
      cwd: __dirname,
      env: { ...webEnv, EXPO_NO_DOTENV: '1', EXPO_PUBLIC_API_URL: '/api' },
      stdio: 'inherit',
    });
    copyTrackedBackend(backend);
    const npm = process.env.npm_execpath;
    if (!npm) throw new Error('请从 npm run dist 执行');
    execFileSync(path.join(node, 'node.exe'), [npm, 'ci', '--omit=dev', '--prefer-offline', '--no-audit', '--no-fund'], {
      cwd: backend,
      stdio: 'inherit',
    });
    fs.mkdirSync(path.join(stage, 'node'));
    for (const file of ['node.exe', 'LICENSE']) {
      fs.copyFileSync(path.join(node, file), path.join(stage, 'node', file));
    }
    fs.cpSync(office, path.join(stage, 'office'), {
      recursive: true,
      filter: source => !/\.msi$/i.test(source),
    });
    fs.cpSync(fonts, path.join(stage, 'fonts'), { recursive: true });
    fs.cpSync(notices, path.join(stage, 'notices'), { recursive: true });
    const builder = require.resolve('electron-builder/out/cli/cli.js');
    execFileSync(process.execPath, [builder, '--config', 'electron-builder.config.cjs',
      '--win', 'nsis', '--x64', '--publish', 'never'], {
      cwd: __dirname,
      env: { ...process.env, BLUEBIRD_PACKAGE_STAGE: stage, BLUEBIRD_PACKAGE_OUTPUT: output },
      stdio: 'inherit',
    });
  } finally {
    if (path.dirname(stage) === scratch && path.basename(stage).startsWith('bluebird-package-')) {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
}

main();
