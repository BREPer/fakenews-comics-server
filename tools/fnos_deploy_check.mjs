#!/usr/bin/env node
/**
 * 部署层全流程校验：fpk 产物 → fnOS 全新安装 → 配置回调 → 旧版升级自愈 → 卸载。
 *
 * 为什么单独一套（与 full_flow_check.mjs 的分工）：
 *   - 这里守「部署」：包是否完整/已签名、清单与脚本是否自洽、compose 是否复用内置 bridge、
 *     fnOS 生命周期脚本（cmd/*）在真实 bash 下的行为 —— 全部用 mock docker 驱动，
 *     不需要本机装 Docker / fnOS。
 *   - full_flow_check.mjs 守「装上之后」：真服务 + 真浏览器从首次设账号到完整使用。
 *
 * 用法：node tools/fnos_deploy_check.mjs [--fpk <path>] [--keep]
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve('.');
const ARGV = process.argv.slice(2);
const argVal = (n) => {
  const i = ARGV.indexOf(n);
  return i >= 0 ? ARGV[i + 1] ?? '' : '';
};
const KEEP = ARGV.includes('--keep');
const posix = (p) => p.replace(/\\/g, '/');
const msys = (p) => posix(p).replace(/^([A-Za-z]):/, (m, d) => '/' + d.toLowerCase());
const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const read = (p) => fs.readFileSync(p, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 断言框架 ---------------- */
let pass = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`);
  } else {
    failures.push(`${name} :: ${extra}`);
    console.log(`  ✗ ${name}  ${extra}`);
  }
}
const section = (t) => console.log(`\n──────── ${t} ────────`);
const run = (cmd, argv, opts = {}) => {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', ...opts });
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
};
// spawn 的 status 在 Windows 上遇到「命令不存在」可能是 null + error
const codeOf = (r) => (r.status === null ? -1 : r.status);

/* ============================================================
 * 0. 定位 fpk 并解包
 * ============================================================ */
section('D0 fpk 定位与结构');
const manifestText = read(path.join(ROOT, 'manifest'));
const verMatch = /^\s*version\s*=\s*(\S+)/m.exec(manifestText);
const VERSION = verMatch?.[1] ?? '';
const FPK = argVal('--fpk') || path.join(ROOT, `com.fakenews.comics-${VERSION}.fpk`);
check('D0 manifest 可读出 version', !!VERSION, `version=${VERSION}`);
check('D0 fpk 存在且非空', fs.existsSync(FPK) && fs.statSync(FPK).size > 1024 * 1024,
  `${path.basename(FPK)} ${fs.existsSync(FPK) ? (fs.statSync(FPK).size / 1048576).toFixed(1) + 'MB' : '缺失'}`);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-deploy-'));
const PKG = path.join(TMP, 'pkg');
fs.mkdirSync(PKG, { recursive: true });
const tarR = run('tar', ['-xzf', msys(FPK), '-C', msys(PKG)]);
check('D0 fpk 可解包（tar.gz）', tarR.status === 0, tarR.err.slice(0, 120));
const tarContents = run('tar', ['tzf', msys(FPK)]).out.split(/\r?\n/).filter(Boolean);

/* ============================================================
 * 1. 包清单 / 签名 / 前端产物 / 生命周期脚本静态检查
 * ============================================================ */
section('D1 清单、签名与包完整性');
const expectedFiles = [
  'manifest', 'ICON.PNG', 'ICON_256.PNG', 'app.tgz',
  'cmd/main', 'cmd/install_init', 'cmd/install_callback', 'cmd/config_init', 'cmd/config_callback',
  'cmd/upgrade_init', 'cmd/upgrade_callback', 'cmd/uninstall_init', 'cmd/uninstall_callback',
  'config/privilege', 'config/resource',
  'wizard/install', 'wizard/config', 'wizard/uninstall',
  'META-INF/developer.crt', 'META-INF/signature.json', 'META-INF/checksums.json',
];
for (const f of expectedFiles) {
  if (!tarContents.includes(f)) check(`D1 包内含 ${f}`, false, '缺失');
}
check('D1 包内必备文件齐全', expectedFiles.every((f) => tarContents.includes(f)),
  `共 ${expectedFiles.length} 项，tar 条目 ${tarContents.length}`);

const mf = Object.fromEntries(
  manifestText.split(/\r?\n/).filter((l) => /^\s*[a-zA-Z_]+\s*=/.test(l)).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  }),
);
check('D1 manifest.appname 与平台包名一致', mf.appname === 'com.fakenews.comics', `appname=${mf.appname}`);
check('D1 manifest 版本与 fpk 文件名一致', mf.version === VERSION && path.basename(FPK).includes(`-${VERSION}.fpk`), `v${mf.version}`);
check('D1 桌面入口键与 appname 命名一致', mf.desktop_applaunchname === 'com.fakenews.comics.Application', mf.desktop_applaunchname);
check('D1 disable_authorization_path=false（保留目录授权）', mf.disable_authorization_path === 'false');
check('D1 应用介绍含 Android APK 下载地址',
  (mf.desc ?? '').includes('https://github.com/BREPer/fakenews-comics-android/releases/latest'));
check('D1 应用介绍覆盖各漫画格式',
  ['cbz', 'cbr', 'zip', 'rar', 'tar', 'cbt', 'pdf', 'epub', '散图'].every((k) => (mf.desc ?? '').includes(k)),
  `desc=${(mf.desc ?? '').slice(0, 60)}…`);

// 签名与证书
let cert = null;
try {
  cert = new crypto.X509Certificate(read(path.join(PKG, 'META-INF/developer.crt')));
} catch (e) {
  check('D1 developer.crt 可解析', false, String(e).slice(0, 80));
}
const sig = JSON.parse(read(path.join(PKG, 'META-INF/signature.json')));
check('D1 developer.crt 为 fnOS 应用中心签发', !!cert && cert.issuer.includes('fnOS App Center CA'), cert?.issuer.replace(/\n/g, ', '));
check('D1 开发者证书主题正确', !!cert && /fnOS Development/.test(cert.subject), cert?.subject.replace(/\n/g, ', '));
check('D1 证书在有效期内', !!cert && new Date(cert.validFrom) <= new Date() && new Date(cert.validTo) > new Date(),
  cert ? `${cert.validFrom.slice(0, 10)} ~ ${cert.validTo.slice(0, 10)}` : '');
const certSha = cert ? crypto.createHash('sha256').update(cert.raw).digest('hex') : '';
check('D1 signature.json 证书指纹与包内证书一致', sig.certificate_sha256 === certSha, `sha256=${certSha.slice(0, 16)}…`);
check('D1 签名算法为 RSA-SHA256 且长度 256 字节',
  sig.algorithm === 'RSA-SHA256' && Buffer.from(sig.signature || '', 'base64').length === 256,
  `alg=${sig.algorithm} len=${Buffer.from(sig.signature || '', 'base64').length}`);

// checksums.json：覆盖除 META-INF 外的所有文件，且逐个哈希匹配
const sums = JSON.parse(read(path.join(PKG, 'META-INF/checksums.json')));
const listed = Object.fromEntries((sums.files || []).map((f) => [f.path, f.sha256]));
let sumBad = [];
for (const [rel, want] of Object.entries(listed)) {
  const p = path.join(PKG, rel);
  if (!fs.existsSync(p) || sha256File(p) !== want) sumBad.push(rel);
}
check('D1 checksums.json 所列文件哈希全部匹配', sumBad.length === 0, sumBad.length ? `不匹配: ${sumBad.join(',')}` : `${Object.keys(listed).length} 个文件`);

const walkFiles = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? walkFiles(p, base) : [posix(path.relative(base, p))];
});
const actualPayload = walkFiles(PKG).filter((f) => !f.startsWith('META-INF/')).sort();
const listedKeys = Object.keys(listed).sort();
check('D1 checksums.json 无遗漏文件', JSON.stringify(actualPayload) === JSON.stringify(listedKeys),
  `实际 ${actualPayload.length} 个 / 记录 ${listedKeys.length} 个`);

// app.tgz 解包并检查关键产物
const APP = path.join(PKG, 'app-unpacked');
fs.mkdirSync(APP, { recursive: true });
const appTarR = run('tar', ['-xzf', msys(path.join(PKG, 'app.tgz')), '-C', msys(APP)]);
check('D1 app.tgz 可解包', appTarR.status === 0, appTarR.err.slice(0, 120));
const appFiles = walkFiles(APP);
for (const f of [
  'docker/docker-compose.yaml',
  'docker/docker-compose.ipv6.yaml',
  'server-go/Dockerfile',
  'server-go/bin/fakenews-comics-server-linux-amd64',
  'server-go/web-dist/index.html',
  'server-go/web-dist/sw.js',
  'ui/config',
  'config/privilege',
  'config/resource',
]) {
  if (!appFiles.includes(f)) check(`D1 app.tgz 含 ${f}`, false, '缺失');
}
check('D1 app.tgz 含服务端二进制 / 前端产物 / compose / 入口配置',
  ['docker/docker-compose.yaml', 'docker/docker-compose.ipv6.yaml', 'server-go/Dockerfile',
    'server-go/bin/fakenews-comics-server-linux-amd64',
    'server-go/web-dist/index.html', 'server-go/web-dist/sw.js', 'ui/config'].every((f) => appFiles.includes(f)),
  `${appFiles.length} 个文件`);

const binPath = path.join(APP, 'server-go/bin/fakenews-comics-server-linux-amd64');
const binBuf = fs.readFileSync(binPath);
const isElf64X64 = binBuf[0] === 0x7f && binBuf[1] === 0x45 && binBuf[2] === 0x4c && binBuf[3] === 0x46 &&
  binBuf[4] === 2 && binBuf.readUInt16LE(18) === 0x3e;
check('D1 服务端为 linux/amd64 静态 ELF', isElf64X64, `${(binBuf.length / 1048576).toFixed(1)}MB`);

const distJs = fs.readdirSync(path.join(APP, 'server-go/web-dist/assets'))
  .filter((n) => /^index-.*\.js$/.test(n))
  .map((n) => read(path.join(APP, 'server-go/web-dist/assets', n)))
  .join('\n');
check('D1 前端产物含 2.1.7 首次设账号表单文案', distJs.includes('首次使用 · 创建管理员账号'));
check('D1 前端产物含登录保护开关文案', distJs.includes('登录保护'));

// Dockerfile 健康检查走免登录接口
const dockerfile = read(path.join(APP, 'server-go/Dockerfile'));
check('D1 镜像健康检查用 -healthcheck（走 /api/health）', dockerfile.includes('-healthcheck') && dockerfile.includes('HEALTHCHECK'));

// ui 入口
const uiCfg = JSON.parse(read(path.join(APP, 'ui/config')));
const entry = uiCfg['.url']?.['com.fakenews.comics.Application'];
check('D1 桌面入口键与 manifest 对应', !!entry);
check('D1 桌面入口端口用 ${wizard_port}', entry?.port === '${wizard_port}', `port=${entry?.port}`);

// compose：复用内置 bridge，不再自动建 project_default 网络
const composePath = path.join(APP, 'docker/docker-compose.yaml');
const composeText = read(composePath);
const composeNoComments = composeText.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
check('D2 compose 显式复用内置 bridge（network_mode: bridge）',
  /^\s{4}network_mode:\s*["']?bridge["']?\s*$/m.test(composeNoComments));
check('D2 compose 不声明顶层 networks（不额外占用网段）', !/^networks\s*:/m.test(composeNoComments));
check('D2 compose 服务名/容器名一致', /^\s{2}fakenews-comics:\s*$/m.test(composeNoComments) && /^\s{4}container_name:\s*fakenews-comics\s*$/m.test(composeNoComments));
check('D2 compose 端口显式只绑 IPv4（0.0.0.0）并映射 3000',
  /-\s*["']0\.0\.0\.0:\$\{wizard_port:-2233\}:3000["']/.test(composeNoComments));
check('D2 compose 不残留未指定宿主 IP 的端口映射（会同时绑 IPv6 全接口）',
  !/-\s*["']\$\{wizard_port:-2233\}:3000["']/.test(composeNoComments));

// IPv6 监听：默认关闭（主文件仅 0.0.0.0），用户主动开启时由脚本叠加 ipv6 文件追加 [::]
const composeIpv6Path = path.join(APP, 'docker/docker-compose.ipv6.yaml');
const composeIpv6 = fs.existsSync(composeIpv6Path) ? read(composeIpv6Path) : '';
const composeIpv6NoComments = composeIpv6.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
check('D2 提供 IPv6 叠加文件（仅追加 [::] 绑定）',
  /-\s*["']\[::\]:\$\{wizard_port:-2233\}:3000["']/.test(composeIpv6NoComments) &&
  !/0\.0\.0\.0:/.test(composeIpv6NoComments));
check('D2 IPv6 叠加文件不单独定义服务（只覆盖 ports）',
  /^\s{2}fakenews-comics:\s*$/m.test(composeIpv6NoComments) && !/^\s*image\s*:/m.test(composeIpv6NoComments));
const mainSrcV6 = read(path.join(PKG, 'cmd/main'));
check('D2 cmd/main 仅当 wizard_ipv6=true 才叠加 ipv6 文件',
  /compose_up\(\)/.test(mainSrcV6) && /docker-compose\.ipv6\.yaml/.test(mainSrcV6) &&
  /W_IPV6.*=.*"true"/.test(mainSrcV6));
check('D2 cmd/main 检测并重建旧版 IPv6 监听容器（自愈回仅 IPv4）',
  mainSrcV6.includes('NetworkSettings.Ports') && mainSrcV6.includes('container_published_ipv6'));
check('D2 config_callback 支持切换 IPv6（叠加/不叠加 ipv6 文件）',
  /docker-compose\.ipv6\.yaml/.test(read(path.join(PKG, 'cmd/config_callback'))));

// 向导里的 IPv6 开关：默认关闭 + 明确风险提示
const wInstall = JSON.parse(read(path.join(PKG, 'wizard/install')));
const wConfig = JSON.parse(read(path.join(PKG, 'wizard/config')));
const flatItems = (w) => w.flatMap((s) => s.items ?? []);
const ipv6Field = (w) => flatItems(w).find((it) => it.field === 'wizard_ipv6');
const ipv6Text = (w) => flatItems(w).map((it) => `${it.helpText ?? ''}${it.label ?? ''}`).join('\n');
check('D2 安装/配置向导提供 wizard_ipv6 开关（默认 false）',
  ipv6Field(wInstall)?.type === 'switch' && ipv6Field(wInstall)?.initValue === 'false' &&
  ipv6Field(wConfig)?.type === 'switch' && ipv6Field(wConfig)?.initValue === 'false',
  JSON.stringify(ipv6Field(wInstall)));
check('D2 向导写明开启 IPv6 的安全风险（公网暴露 / 未授权访问）',
  ['公网', '风险'].every((k) => ipv6Text(wInstall).includes(k)) &&
  ['公网', '风险'].every((k) => ipv6Text(wConfig).includes(k)));
check('D2 compose 漫画目录用 ${wizard_comic_root} 只读挂载',
  /\$\{wizard_comic_root:-\/comics\}:\/comics:ro/.test(composeNoComments));
check('D2 compose 数据目录挂载用 ${TRIM_PKGVAR}',
  /\$\{TRIM_PKGVAR:-\/var\/lib\/fakenews-comics\}\/data:\/data/.test(composeNoComments));
check('D2 compose 不残留旧的 ${COMIC_ROOT}/${APP_PORT} 变量引用',
  !/\$\{?(COMIC_ROOT|APP_PORT)\b/.test(composeNoComments));

// config/
const priv = JSON.parse(read(path.join(PKG, 'config/privilege')));
check('D2 config/privilege 运行用户加入 docker 组', Array.isArray(priv['join-groups']) && priv['join-groups'].includes('docker'),
  JSON.stringify(priv['join-groups']));
check('D2 config/privilege run-as=package', priv.defaults?.['run-as'] === 'package');
const res = JSON.parse(read(path.join(PKG, 'config/resource')));
check('D2 config/resource docker-project 固定为 fakenews-comics（合法项目名）',
  res['docker-project']?.projects?.[0]?.name === 'fakenews-comics',
  JSON.stringify(res['docker-project']?.projects?.[0]));
check('D2 config/resource data-share 含 fakenews-comics/data',
  (res['data-share']?.shares ?? []).some((s) => s.name === 'fakenews-comics/data'));

// 生命周期脚本（cmd/* 为 bash；wizard/* 为 JSON 向导定义）：LF + bash 语法 + 不使用含点号的 TRIM_APPNAME 作为 compose 项目名
const cmdFiles = fs.readdirSync(path.join(PKG, 'cmd')).map((n) => `cmd/${n}`);
const wizardFiles = fs.readdirSync(path.join(PKG, 'wizard')).map((n) => `wizard/${n}`);
let crlfFiles = [];
let syntaxBad = [];
let nonShebang = [];
for (const rel of [...cmdFiles, ...wizardFiles]) {
  if (fs.readFileSync(path.join(PKG, rel)).includes(0x0d)) crlfFiles.push(rel);
}
for (const rel of cmdFiles) {
  const txt = read(path.join(PKG, rel));
  if (!txt.startsWith('#!')) nonShebang.push(rel);
  const r = run('bash', ['-n', msys(path.join(PKG, rel))]);
  if (r.status !== 0) syntaxBad.push(`${rel}:${r.err.trim().split('\n')[0]}`);
}
check('D2 cmd/ + wizard/ 文件全部 LF（无 CRLF）', crlfFiles.length === 0, crlfFiles.join(','));
check('D2 cmd/* 脚本全部以 #! 开头', nonShebang.length === 0, nonShebang.join(','));
check('D2 cmd/* 脚本 bash -n 全部通过', syntaxBad.length === 0, syntaxBad.join(' | '));
let wizardJsonBad = [];
for (const rel of wizardFiles) {
  try { JSON.parse(read(path.join(PKG, rel))); } catch { wizardJsonBad.push(rel); }
}
check('D2 wizard/* 为合法 JSON', wizardJsonBad.length === 0, wizardJsonBad.join(','));

const cmdAll = cmdFiles.map((rel) => read(path.join(PKG, rel))).join('\n');
const cmdNoComments = cmdAll.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
check('D2 生命周期脚本不用 $TRIM_APPNAME 作 compose -p 项目名',
  !/-p\s+"?\$\{?TRIM_APPNAME\}?"?/.test(cmdNoComments));
check('D2 cmd/main 与 config_callback 固定 COMPOSE_PROJECT=fakenews-comics',
  (read(path.join(PKG, 'cmd/main')).match(/COMPOSE_PROJECT="fakenews-comics"/g) || []).length >= 1 &&
  read(path.join(PKG, 'cmd/config_callback')).includes('COMPOSE_PROJECT="fakenews-comics"'));
const mainText = read(path.join(PKG, 'cmd/main'));
check('D2 cmd/main 含旧网络自愈与清理逻辑',
  mainText.includes('HostConfig.NetworkMode') && mainText.includes('cleanup_legacy_network') && mainText.includes('_default'));
check('D2 cmd/main 网络自愈不限固定网络名（除 bridge/host/none 外都重建）',
  /case "\$NET_MODE" in/.test(mainText) && /bridge\|host\|none/.test(mainText));
check('D2 uninstall_init 清理遗留的 compose 自定义网络',
  read(path.join(PKG, 'cmd/uninstall_init')).includes('docker network rm'));
const wizardInstall = read(path.join(PKG, 'wizard/install'));
check('D2 安装向导声明 wizard_port / wizard_comic_root',
  wizardInstall.includes('wizard_port') && wizardInstall.includes('wizard_comic_root'));

/* ============================================================
 * 2. mock docker 生命周期模拟
 * ============================================================ */
section('D3 模拟 fnOS 全新安装（install_init → install_callback → main status）');
const DEPLOY = path.join(TMP, 'apdest');          // TRIM_APPDEST
const VARDIR = path.join(TMP, 'pkgvar');          // TRIM_PKGVAR
const TEMPLOG = path.join(TMP, 'trim-temp.log');
const MOCK_STATE = path.join(TMP, 'docker-state.json');
const MOCK_LOG = path.join(TMP, 'docker-log.jsonl');
const BASH_ENV = path.join(TMP, 'mock-docker-env.sh');
fs.mkdirSync(DEPLOY, { recursive: true });
fs.mkdirSync(VARDIR, { recursive: true });
// 把包铺到 TRIM_APPDEST（fnOS 安装后的目录布局：顶层文件 + app.tgz 解包内容）
fs.cpSync(PKG, DEPLOY, { recursive: true });
const appTarInDeploy = path.join(DEPLOY, 'app.tgz');
if (fs.existsSync(appTarInDeploy)) {
  run('tar', ['-xzf', msys(appTarInDeploy), '-C', msys(DEPLOY)]);
  fs.rmSync(appTarInDeploy, { force: true });
}
fs.rmSync(path.join(DEPLOY, 'META-INF'), { recursive: true, force: true });
fs.rmSync(path.join(DEPLOY, 'app-unpacked'), { recursive: true, force: true });
fs.writeFileSync(BASH_ENV, [
  '# 由 tools/fnos_deploy_check.mjs 生成：把 docker 变成 shell 函数，底层转给 mock_docker.mjs',
  'docker() { node "$MOCK_DOCKER_JS" "$@"; }',
  'export -f docker 2>/dev/null || true',
  '',
].join('\n'));

const baseEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME ?? '',
  SYSTEMROOT: process.env.SYSTEMROOT ?? '',
  TRIM_APPDEST: msys(DEPLOY),
  TRIM_PKGVAR: msys(VARDIR),
  TRIM_TEMP_LOGFILE: msys(TEMPLOG),
  TRIM_APPNAME: 'com.fakenews.comics',
  TZ: 'Asia/Shanghai',
  BASH_ENV: msys(BASH_ENV),
  MOCK_DOCKER_JS: msys(path.join(ROOT, 'tools', 'lib', 'mock_docker.mjs')),
  MOCK_DOCKER_STATE: msys(MOCK_STATE),
  MOCK_DOCKER_LOG: msys(MOCK_LOG),
  // 防止 MSYS 把传给 native node 的环境变量里的 Unix 路径（/mnt/comics）改写成 Windows 路径
  MSYS2_ENV_CONV_EXCL: 'wizard_comic_root;MOCK_DOCKER_JS;MOCK_DOCKER_STATE;MOCK_DOCKER_LOG',
};
const writeState = (s) => fs.writeFileSync(MOCK_STATE, JSON.stringify(s));
const readState = () => {
  try { return JSON.parse(read(MOCK_STATE)); } catch { return { container: null, networks: [] }; }
};
const readLog = () => (fs.existsSync(MOCK_LOG)
  ? read(MOCK_LOG).split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  : []);
const clearLog = () => fs.writeFileSync(MOCK_LOG, '');
writeState({ container: null, networks: [], composeUpCalls: 0, forceRecreateCalls: 0 });
clearLog();

const lifecycle = (script, extraEnv = {}) => {
  const r = run('bash', [msys(path.join(DEPLOY, script)), ...(extraEnv.__args ?? [])], {
    cwd: DEPLOY,
    env: { ...baseEnv, ...extraEnv },
  });
  return r;
};
const mainAction = (action, extraEnv = {}) => {
  const r = run('bash', [msys(path.join(DEPLOY, 'cmd/main')), action], { cwd: DEPLOY, env: { ...baseEnv, ...extraEnv } });
  return r;
};
const parseEnvFile = (p) => Object.fromEntries(read(p).split(/\r?\n/).filter((l) => l.includes('=') && !l.trim().startsWith('#'))
  .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));

// --- 安装前校验 ---
const ii1 = lifecycle('cmd/install_init', { wizard_port: '2299', wizard_comic_root: '/mnt/comics' });
check('D3 install_init 合法参数通过', codeOf(ii1) === 0, ii1.err.slice(0, 100));
const ii2 = lifecycle('cmd/install_init', { wizard_port: '99999', wizard_comic_root: '/mnt/comics' });
check('D3 install_init 拒绝非法端口', codeOf(ii2) !== 0);
const ii3 = lifecycle('cmd/install_init', { wizard_port: '2299', wizard_comic_root: 'relative/path' });
check('D3 install_init 拒绝相对路径漫画目录', codeOf(ii3) !== 0);
const ii4 = lifecycle('cmd/install_init', { wizard_port: '2299', wizard_comic_root: '/mnt/no-such-dir-yet' });
check('D3 install_init 漫画目录不存在仅警告不阻断', codeOf(ii4) === 0);

// --- 安装后回调 ---
const ic = lifecycle('cmd/install_callback', { wizard_port: '2299', wizard_comic_root: '/mnt/comics' });
check('D3 install_callback 成功', codeOf(ic) === 0, ic.err.slice(0, 100));
const envRoot = path.join(DEPLOY, '.env');
const envDocker = path.join(DEPLOY, 'docker/.env');
check('D3 install_callback 生成根 .env 与 docker/.env',
  fs.existsSync(envRoot) && fs.existsSync(envDocker));
const e1 = parseEnvFile(envRoot);
const e2 = parseEnvFile(envDocker);
check('D3 .env 写入向导的漫画目录与端口',
  e1.wizard_comic_root === '/mnt/comics' && e1.wizard_port === '2299' &&
  e2.wizard_comic_root === '/mnt/comics' && e2.wizard_port === '2299', JSON.stringify(e1));
check('D3 .env 写入 TRIM_PKGVAR 与 TZ', e1.TRIM_PKGVAR === msys(VARDIR) && !!e1.TZ);
check('D3 未开启 IPv6 时 .env 落 wizard_ipv6=false', e1.wizard_ipv6 === 'false' && e2.wizard_ipv6 === 'false',
  `root=${e1.wizard_ipv6} docker=${e2.wizard_ipv6}`);
check('D3 install_callback 预建 data/db 与 data/cache',
  fs.existsSync(path.join(VARDIR, 'data/db')) && fs.existsSync(path.join(VARDIR, 'data/cache')));

// --- 首次 status：容器不存在 → compose up 创建 ---
clearLog();
const st1 = mainAction('status', { wizard_port: '2299', wizard_comic_root: '/mnt/comics' });
check('D3 首启 status 返回 0（容器已创建并运行）', codeOf(st1) === 0, `${st1.out}${st1.err}`.slice(0, 140));
let s = readState();
check('D3 容器由 compose 创建并处于运行态', !!s.container && s.container.running === true, JSON.stringify(s.container));
check('D3 容器复用 Docker 内置 bridge（未创建自定义网络）',
  s.container?.networkMode === 'bridge' && (s.networks ?? []).length === 0,
  `netmode=${s.container?.networkMode} networks=${JSON.stringify(s.networks)}`);
check('D3 容器漫画目录挂载源=向导填写值', s.container?.mountSource === '/mnt/comics', s.container?.mountSource);
check('D3 compose 项目名=fakenews-comics（含点号的 TRIM_APPNAME 未被用作 -p）',
  s.container?.project === 'fakenews-comics', `project=${s.container?.project}`);
const upLogs1 = readLog().filter((l) => l.effect === 'compose-up');
check('D3 compose up 由 cmd/main 在 docker/ 目录下发',
  upLogs1.length === 1 && /docker$/.test(posix(upLogs1[0].cwd ?? '')),
  `调用 ${upLogs1.length} 次 cwd=${posix(upLogs1[0]?.cwd ?? '')}`);
check('D3 全新安装不做无谓的 --force-recreate', upLogs1[0]?.forceRecreate === false);
check('D3 全新安装默认仅监听 IPv4（未发布 [::]）',
  s.container?.publishedIPv6 === false && upLogs1[0]?.publishedIPv6 === false &&
  !(upLogs1[0]?.files ?? []).some((f) => /ipv6/.test(f)),
  `publishedIPv6=${s.container?.publishedIPv6} files=${JSON.stringify(upLogs1[0]?.files)}`);

// --- 幂等：再次 status 不应重复 compose up ---
const upBefore = s.composeUpCalls;
const st2 = mainAction('status', { wizard_port: '2299', wizard_comic_root: '/mnt/comics' });
s = readState();
check('D3 容器健康时再次 status 返回 0 且不重建',
  codeOf(st2) === 0 && s.composeUpCalls === upBefore, `composeUpCalls ${upBefore}→${s.composeUpCalls}`);

// --- 运行态：start/stop/未知动作/容器停止 ---
check('D3 main start 返回 0', codeOf(mainAction('start')) === 0);
check('D3 main stop 返回 0', codeOf(mainAction('stop')) === 0);
check('D3 main 未知动作返回非 0', codeOf(mainAction('bogus')) !== 0);
writeState({ ...readState(), container: { ...readState().container, running: false } });
const stStopped = mainAction('status');
check('D3 容器停止时 status 返回 3（未运行）', codeOf(stStopped) === 3, `exit=${codeOf(stStopped)}`);
writeState({ ...readState(), container: { ...readState().container, running: true } });

/* ---------------- 配置回调 ---------------- */
section('D4 配置回调（config_init / config_callback）');
const ci1 = lifecycle('cmd/config_init', { wizard_port: '65536', wizard_comic_root: '/mnt/comics' });
const ci2 = lifecycle('cmd/config_init', { wizard_port: '2300', wizard_comic_root: 'mnt/comics' });
const ci3 = lifecycle('cmd/config_init', { wizard_port: '2300', wizard_comic_root: '/mnt/comics2' });
check('D4 config_init 校验端口与绝对路径', codeOf(ci1) !== 0 && codeOf(ci2) !== 0 && codeOf(ci3) === 0);

clearLog();
const cc = lifecycle('cmd/config_callback', { wizard_port: '2300', wizard_comic_root: '/mnt/comics2' });
check('D4 config_callback 成功', codeOf(cc) === 0, `${cc.out}${cc.err}`.slice(0, 120));
const e1b = parseEnvFile(envRoot);
const e2b = parseEnvFile(envDocker);
check('D4 两份 .env 均更新为新的目录与端口',
  e1b.wizard_comic_root === '/mnt/comics2' && e1b.wizard_port === '2300' &&
  e2b.wizard_comic_root === '/mnt/comics2' && e2b.wizard_port === '2300',
  `root=${e1b.wizard_comic_root} port=${e1b.wizard_port}`);
s = readState();
check('D4 配置回调强制重建容器并切到新挂载源',
  s.container?.mountSource === '/mnt/comics2' && s.forceRecreateCalls === 1 && s.container?.networkMode === 'bridge',
  `mount=${s.container?.mountSource} recreate=${s.forceRecreateCalls} net=${s.container?.networkMode}`);
check('D4 重建后仍无自定义网络', (s.networks ?? []).length === 0, JSON.stringify(s.networks));
check('D4 未传 wizard_ipv6 时保留默认关闭（不误开启 IPv6）',
  e1b.wizard_ipv6 === 'false' && e2b.wizard_ipv6 === 'false' && s.container?.publishedIPv6 === false,
  `env=${e1b.wizard_ipv6} publishedIPv6=${s.container?.publishedIPv6}`);

/* ---------------- 旧版升级 ---------------- */
section('D5 旧版升级（upgrade_init / upgrade_callback / 网络与挂载自愈）');
// 模拟 2.1.6 容器：仍挂在 compose 自动创建的自定义 bridge 上，网络仍存在
writeState({
  container: {
    id: 'legacy-cid-216', running: true, networkMode: 'fakenews-comics_default',
    mountSource: '/mnt/comics2', project: 'fakenews-comics', composeCwd: posix(path.join(DEPLOY, 'docker')),
  },
  networks: ['fakenews-comics_default'],
  composeUpCalls: 0,
  forceRecreateCalls: 0,
});
const dbFile = path.join(VARDIR, 'data/db/fakenews-comics.db');
fs.writeFileSync(dbFile, 'legacy-sqlite-fixture');
clearLog();

const ui = lifecycle('cmd/upgrade_init');
check('D5 upgrade_init 返回 0', codeOf(ui) === 0, ui.err.slice(0, 100));
const baks = fs.readdirSync(path.dirname(dbFile)).filter((n) => n.startsWith('fakenews-comics.db.bak-'));
check('D5 upgrade_init 升级前备份数据库', baks.length === 1 && read(path.join(path.dirname(dbFile), baks[0])) === 'legacy-sqlite-fixture',
  baks.join(','));

const uc = lifecycle('cmd/upgrade_callback');
const e1c = parseEnvFile(envRoot);
const e2c = parseEnvFile(envDocker);
check('D5 upgrade_callback 保留既有目录/端口不被冲回默认',
  codeOf(uc) === 0 && e1c.wizard_comic_root === '/mnt/comics2' && e1c.wizard_port === '2300' &&
  e2c.wizard_comic_root === '/mnt/comics2' && e2c.wizard_port === '2300',
  `root=${e1c.wizard_comic_root} port=${e1c.wizard_port}`);
check('D5 upgrade_callback 为旧版本补写 wizard_ipv6=false（默认仅 IPv4）',
  e1c.wizard_ipv6 === 'false' && e2c.wizard_ipv6 === 'false',
  `root=${e1c.wizard_ipv6} docker=${e2c.wizard_ipv6}`);

clearLog();
const stUp = mainAction('status');
s = readState();
const upLogs = readLog();
const upIdx = upLogs.findIndex((l) => l.effect === 'compose-up');
const rmIdx = upLogs.findIndex((l) => l.effect === 'network-rm-ok');
check('D5 旧网络容器在 status 时被自愈重建', codeOf(stUp) === 0 && upIdx >= 0 && upLogs[upIdx].forceRecreate === true,
  `exit=${codeOf(stUp)} up=${upIdx}`);
check('D5 重建后容器切到内置 bridge', s.container?.networkMode === 'bridge', s.container?.networkMode);
check('D5 遗留的自定义网络 fakenews-comics_default 已删除', Array.isArray(s.networks) && s.networks.length === 0 && rmIdx > upIdx,
  `networks=${JSON.stringify(s.networks)} order up=${upIdx} rm=${rmIdx}`);
check('D5 挂载源保持正确（未被误改）', s.container?.mountSource === '/mnt/comics2', s.container?.mountSource);

// 自愈后的幂等性
const recreateAfterHeal = s.forceRecreateCalls;
const stHealthy = mainAction('status');
s = readState();
check('D5 自愈完成后再次 status 不再重建',
  codeOf(stHealthy) === 0 && s.forceRecreateCalls === recreateAfterHeal && s.composeUpCalls === 1,
  `recreate=${s.forceRecreateCalls} up=${s.composeUpCalls}`);

// 手工 `docker compose up`（不带 -p）会按目录名派生网络（如 docker_default）：
// 自愈不能只认 fakenews-comics_default，任何非内置网络模式都要切回 bridge
writeState({
  ...s,
  container: { ...s.container, networkMode: 'docker_default' },
  networks: ['docker_default'],
  forceRecreateCalls: 0,
  composeUpCalls: 0,
});
const stOtherNet = mainAction('status');
s = readState();
check('D5 其它自定义网络（如目录名派生的 docker_default）也会自愈到 bridge',
  codeOf(stOtherNet) === 0 && s.container?.networkMode === 'bridge' && s.forceRecreateCalls === 1,
  `exit=${codeOf(stOtherNet)} net=${s.container?.networkMode} recreate=${s.forceRecreateCalls}`);

// host / none 等非自定义 bridge 的网络模式不做无谓重建（不误伤用户显式配置）
writeState({
  ...s,
  container: { ...s.container, networkMode: 'host' },
  forceRecreateCalls: 0,
  composeUpCalls: 0,
});
const stHostNet = mainAction('status');
s = readState();
check('D5 容器处于 host 网络模式时不误触发重建',
  codeOf(stHostNet) === 0 && s.forceRecreateCalls === 0,
  `exit=${codeOf(stHostNet)} recreate=${s.forceRecreateCalls}`);
writeState({ ...s, container: { ...s.container, networkMode: 'bridge' } });

// 仅挂载源漂移（旧 compose 变量替换失败留下的 /comics）→ status 自愈
writeState({
  ...s,
  container: { ...s.container, mountSource: '/comics' },
  forceRecreateCalls: 0,
  composeUpCalls: 0,
});
const stMount = mainAction('status');
s = readState();
check('D5 挂载源漂移（/comics → 期望值）时强制重建恢复',
  codeOf(stMount) === 0 && s.container?.mountSource === '/mnt/comics2' && s.forceRecreateCalls === 1,
  `exit=${codeOf(stMount)} mount=${s.container?.mountSource} recreate=${s.forceRecreateCalls}`);

// 旧字段名 .env（<=2.1.2）也能被 upgrade_callback 迁移，不丢配置
fs.writeFileSync(envDocker, 'COMIC_ROOT=/mnt/old-legacy\nAPP_PORT=2288\nTRIM_PKGVAR=' + posix(VARDIR) + '\nTZ=Asia/Shanghai\n');
fs.writeFileSync(envRoot, 'COMIC_ROOT=/mnt/old-legacy\nAPP_PORT=2288\nTRIM_PKGVAR=' + posix(VARDIR) + '\nTZ=Asia/Shanghai\n');
const uc2 = lifecycle('cmd/upgrade_callback');
const e2d = parseEnvFile(envDocker);
check('D5 upgrade_callback 迁移旧键 COMIC_ROOT/APP_PORT',
  codeOf(uc2) === 0 && e2d.wizard_comic_root === '/mnt/old-legacy' && e2d.wizard_port === '2288',
  `root=${e2d.wizard_comic_root} port=${e2d.wizard_port}`);

/* ---------------- IPv6 监听：默认关闭 + 主动开启 + 旧容器自愈 ---------------- */
section('D5b IPv6 监听默认关闭（审核项）与用户主动开启');
// 模拟 2.1.7 容器：端口映射未指定宿主 IP，Docker 同时发布 0.0.0.0 与 [::]
writeState({
  container: {
    id: 'legacy-cid-v6', running: true, networkMode: 'bridge',
    mountSource: '/mnt/comics2', hostPort: '2300', publishedIPv6: true,
    composeFiles: [], project: 'fakenews-comics', composeCwd: posix(path.join(DEPLOY, 'docker')),
  },
  networks: [],
  composeUpCalls: 0,
  forceRecreateCalls: 0,
});
clearLog();
const stV6Heal = mainAction('status');
s = readState();
const healLogs = readLog().filter((l) => l.effect === 'compose-up');
check('D5b 旧版 IPv6 公网监听容器在 status 时被自愈重建为仅 IPv4',
  codeOf(stV6Heal) === 0 && s.forceRecreateCalls === 1 && s.container?.publishedIPv6 === false,
  `exit=${codeOf(stV6Heal)} recreate=${s.forceRecreateCalls} publishedIPv6=${s.container?.publishedIPv6}`);
check('D5b 自愈重建不叠加 ipv6 文件',
  healLogs.length === 1 && !(healLogs[0].files ?? []).some((f) => /ipv6/.test(f)),
  JSON.stringify(healLogs[0]?.files));

const recreateAfterV6Heal = s.forceRecreateCalls;
const stV6Idem = mainAction('status');
s = readState();
check('D5b 已仅 IPv4 时再次 status 不重建',
  codeOf(stV6Idem) === 0 && s.forceRecreateCalls === recreateAfterV6Heal,
  `recreate=${s.forceRecreateCalls}`);

// 用户在配置向导主动开启 IPv6
clearLog();
const ccV6On = lifecycle('cmd/config_callback', {
  wizard_port: '2300', wizard_comic_root: '/mnt/comics2', wizard_ipv6: 'true',
});
s = readState();
const eOn = parseEnvFile(envDocker);
const onLogs = readLog().filter((l) => l.effect === 'compose-up');
check('D5b 配置向导开启 IPv6：.env 写 wizard_ipv6=true 且叠加 ipv6 文件重建',
  codeOf(ccV6On) === 0 && eOn.wizard_ipv6 === 'true' && s.container?.publishedIPv6 === true &&
  (onLogs[0]?.files ?? []).includes('docker-compose.yaml') &&
  (onLogs[0]?.files ?? []).includes('docker-compose.ipv6.yaml'),
  `exit=${codeOf(ccV6On)} env=${eOn.wizard_ipv6} files=${JSON.stringify(onLogs[0]?.files)}`);
check('D5b 开启后 inspect 同时含 IPv4 与 IPv6 绑定',
  onLogs[0]?.publishedIPv6 === true && s.container?.hostPort === '2300');

// 开启状态下的主脚本幂等：环境变量 wizard_ipv6=true，容器已有 [::] → 不重建
const recreateAfterOn = s.forceRecreateCalls;
const stV6On = mainAction('status', { wizard_port: '2300', wizard_comic_root: '/mnt/comics2', wizard_ipv6: 'true' });
s = readState();
check('D5b IPv6 已开启且容器匹配时 status 不重建',
  codeOf(stV6On) === 0 && s.forceRecreateCalls === recreateAfterOn && s.container?.publishedIPv6 === true,
  `exit=${codeOf(stV6On)} recreate=${s.forceRecreateCalls}`);

// 只从 .env 读取 wizard_ipv6=true（升级后 fnOS 未注入该变量时）也能保持一致
writeState({ ...s, container: { ...s.container, publishedIPv6: false }, forceRecreateCalls: 0 });
clearLog();
const stV6Env = mainAction('status', { wizard_port: '2300', wizard_comic_root: '/mnt/comics2' });
s = readState();
check('D5b 向导环境未注入时按 .env 的 wizard_ipv6=true 恢复 IPv6 监听',
  codeOf(stV6Env) === 0 && s.forceRecreateCalls === 1 && s.container?.publishedIPv6 === true,
  `exit=${codeOf(stV6Env)} recreate=${s.forceRecreateCalls} publishedIPv6=${s.container?.publishedIPv6}`);

// 用户主动关闭 IPv6
clearLog();
const ccV6Off = lifecycle('cmd/config_callback', {
  wizard_port: '2300', wizard_comic_root: '/mnt/comics2', wizard_ipv6: 'false',
});
s = readState();
const eOff = parseEnvFile(envDocker);
const offLogs = readLog().filter((l) => l.effect === 'compose-up');
check('D5b 配置向导关闭 IPv6：.env 写 false 且重建回仅 IPv4',
  codeOf(ccV6Off) === 0 && eOff.wizard_ipv6 === 'false' && s.container?.publishedIPv6 === false &&
  !(offLogs[0]?.files ?? []).some((f) => /ipv6/.test(f)),
  `exit=${codeOf(ccV6Off)} env=${eOff.wizard_ipv6} publishedIPv6=${s.container?.publishedIPv6}`);

/* ---------------- 卸载 ---------------- */
section('D6 卸载（uninstall_init / uninstall_callback）');
clearLog();
const unInit = lifecycle('cmd/uninstall_init');
const unLogs = readLog().filter((l) => l.effect === 'compose-down');
s = readState();
check('D6 uninstall_init 用固定项目名执行 compose down', codeOf(unInit) === 0 && unLogs.length === 1 && unLogs[0].project === 'fakenews-comics',
  `exit=${codeOf(unInit)} logs=${JSON.stringify(unLogs)}`);
check('D6 uninstall_init 移除容器', !s.container);

// 旧版遗留的自定义网络（自愈从未跑过 / 失败时仍可能存在）：卸载也要清掉
writeState({
  container: { id: 'legacy-cid', running: false, networkMode: 'fakenews-comics_default', mountSource: '/mnt/comics2', project: 'fakenews-comics' },
  networks: ['fakenews-comics_default'],
  composeUpCalls: 0,
  forceRecreateCalls: 0,
});
clearLog();
const unInit2 = lifecycle('cmd/uninstall_init');
const sAfterUn2 = readState();
check('D6 卸载时清理遗留的 fakenews-comics_default 网络',
  codeOf(unInit2) === 0 && (sAfterUn2.networks ?? []).length === 0 && !sAfterUn2.container,
  `exit=${codeOf(unInit2)} networks=${JSON.stringify(sAfterUn2.networks)}`);
// 网络不存在时 rm 失败不应让卸载失败
const unInit3 = lifecycle('cmd/uninstall_init');
check('D6 遗留网络不存在时卸载仍返回 0（rm 失败被忽略）', codeOf(unInit3) === 0, `exit=${codeOf(unInit3)}`);

fs.writeFileSync(path.join(VARDIR, 'data/db/keep.marker'), 'x');
const unCbKeep = lifecycle('cmd/uninstall_callback', { wizard_data_action: 'keep' });
check('D6 卸载选择保留数据时不删数据目录', codeOf(unCbKeep) === 0 && fs.existsSync(path.join(VARDIR, 'data/db/keep.marker')));
const unCbDel = lifecycle('cmd/uninstall_callback', { wizard_data_action: 'delete' });
check('D6 卸载选择删除数据时清空数据目录', codeOf(unCbDel) === 0 && !fs.existsSync(VARDIR));

/* ---------------- 收尾 ---------------- */
if (!KEEP) {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 占用忽略 */ }
} else {
  console.log(`\n保留临时目录：${TMP}`);
}
console.log('\n' + '='.repeat(66));
console.log(`部署层全流程校验：通过 ${pass} · 失败 ${failures.length}`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log('  ✗ ' + f);
}
console.log('='.repeat(66));
process.exit(failures.length ? 1 : 0);
