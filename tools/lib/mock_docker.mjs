/**
 * fnOS 生命周期脚本测试用的 mock `docker`（由 tools/fnos_deploy_check.mjs 通过
 * BASH_ENV 注入成 shell 函数调用，不依赖 PATH 上的可执行文件扩展名）。
 *
 * 支持的生命周期脚本真实用到的子命令：
 *   docker inspect -f <fmt> <name>      （State.Running / .Id / HostConfig.NetworkMode / range .Mounts /
 *                                        {{json .NetworkSettings.Ports}}）
 *   docker compose [-p <project>] [-f file]... up -d [--force-recreate]
 *   docker compose [-p <project>] down -v
 *   docker network rm <name>
 *
 * 状态落盘到 MOCK_DOCKER_STATE（JSON），每次调用追加到 MOCK_DOCKER_LOG（JSONL），
 * 供断言「脚本到底发了什么命令、容器最终挂在哪个网络/哪个挂载源」。
 */
import fs from 'node:fs';

// bash 侧传入的是 MSYS 风格路径（/c/...），Node 需要还原成 C:/...
const win = (p) => (p || '').replace(/^\/([a-zA-Z])\//, (m, d) => d.toUpperCase() + ':/');
const STATE = win(process.env.MOCK_DOCKER_STATE);
const LOG = win(process.env.MOCK_DOCKER_LOG);
const argv = process.argv.slice(2);

function load() {
  try {
    return JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch {
    return { container: null, networks: [], composeUpCalls: 0, forceRecreateCalls: 0 };
  }
}
function save(s) {
  const tmp = `${STATE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, STATE);
}
function log(extra = {}) {
  if (!LOG) return;
  try {
    fs.appendFileSync(LOG, JSON.stringify({ argv, cwd: process.cwd(), ...extra }) + '\n');
  } catch { /* 日志失败不影响模拟 */ }
}
function readEnvValue(file, key) {
  try {
    const line = fs.readFileSync(file, 'utf8').split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
    return line ? line.slice(key.length + 1).trim() : '';
  } catch {
    return '';
  }
}

if (!STATE) {
  console.error('mock docker: MOCK_DOCKER_STATE 未设置');
  process.exit(1);
}

const cmd = argv[0] ?? '';

if (cmd === '--version' || cmd === 'version' || cmd === 'info') {
  console.log('mock-docker 27.0.0');
  log({ effect: 'info' });
  process.exit(0);
}

if (cmd === 'inspect') {
  const fi = argv.indexOf('-f');
  const fmt = fi >= 0 ? argv[fi + 1] ?? '' : '';
  const name = argv[argv.length - 1];
  const s = load();
  const c = s.container;
  log({ effect: 'inspect', format: fmt, name, exists: !!c });
  if (!c) {
    console.error(`Error: No such object: ${name}`);
    process.exit(1);
  }
  if (fmt.includes('.State.Running')) console.log(String(!!c.running));
  else if (fmt.includes('HostConfig.NetworkMode')) console.log(c.networkMode ?? '');
  else if (fmt.includes('range .Mounts')) console.log(c.mountSource ?? '');
  else if (fmt.includes('.NetworkSettings.Ports')) {
    // 与真实 docker inspect 一致：只列实际发布到宿主机的绑定。
    // 未显式指定宿主 IP 的旧版映射会同时出现 0.0.0.0 与 ::（IPv6 全接口）；
    // 显式 0.0.0.0 时只有 IPv4；叠加 ipv6 文件时再追加 :: 绑定。
    const port = c.hostPort || '2233';
    const bindings = [{ HostIp: '0.0.0.0', HostPort: port }];
    if (c.publishedIPv6) bindings.push({ HostIp: '::', HostPort: port });
    console.log(JSON.stringify({ '3000/tcp': bindings }));
  } else console.log(c.id ?? 'mock-container');
  process.exit(0);
}

if (cmd === 'network') {
  const sub = argv[1] ?? '';
  if (sub === 'rm') {
    const name = argv[2] ?? '';
    const s = load();
    const idx = s.networks.indexOf(name);
    if (idx < 0) {
      console.error(`Error response from daemon: network ${name} not found`);
      log({ effect: 'network-rm-missing', name });
      process.exit(1);
    }
    if (s.container && s.container.networkMode === name) {
      console.error(`Error response from daemon: error while removing network: network ${name} has active endpoints`);
      log({ effect: 'network-rm-in-use', name });
      process.exit(1);
    }
    s.networks.splice(idx, 1);
    save(s);
    console.log(name);
    log({ effect: 'network-rm-ok', name });
    process.exit(0);
  }
  if (sub === 'ls') {
    const s = load();
    for (const n of s.networks) console.log(n);
    log({ effect: 'network-ls' });
    process.exit(0);
  }
  log({ effect: 'network-other' });
  process.exit(0);
}

if (cmd === 'compose') {
  let i = 1;
  let project = '';
  const files = [];
  while (i < argv.length) {
    const a = argv[i];
    if (a === '-p' || a === '--project-name') {
      project = argv[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (a === '-f' || a === '--file') {
      files.push(argv[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (a.startsWith('-')) {
      i++;
      continue;
    }
    break;
  }
  const sub = argv[i] ?? '';
  const rest = argv.slice(i + 1);
  if (!project) project = (process.cwd().split(/[\\/]/).pop() || 'default').toLowerCase();

  // 与真实 docker compose 一致：项目名非法时直接拒绝（APP_CRASH 的根因就是这个）
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) {
    console.error(`invalid project name "${project}": must consist only of lowercase alphanumeric characters, hyphens, and underscores as well as start with a letter or number`);
    log({ effect: 'compose-invalid-project', project, sub });
    process.exit(1);
  }

  const s = load();
  if (sub === 'up') {
    const forceRecreate = rest.includes('--force-recreate');
    let composeText = '';
    try {
      composeText = fs.readFileSync('docker-compose.yaml', 'utf8');
    } catch { /* 目录不对时当作没有 compose 文件 */ }
    const nm = /^\s*network_mode:\s*["']?([A-Za-z0-9_.-]+)["']?\s*$/m.exec(composeText);
    const explicitMode = nm ? nm[1] : '';
    let networkMode;
    if (explicitMode) {
      networkMode = explicitMode; // bridge / host / ...
    } else {
      networkMode = `${project}_default`;
      if (!s.networks.includes(networkMode)) s.networks.push(networkMode);
    }
    const root =
      process.env.wizard_comic_root ||
      readEnvValue('.env', 'wizard_comic_root') ||
      readEnvValue('../.env', 'wizard_comic_root') ||
      '/comics';
    const hostPort =
      process.env.wizard_port ||
      readEnvValue('.env', 'wizard_port') ||
      readEnvValue('../.env', 'wizard_port') ||
      '2233';
    // 与真实 compose 合并行为一致：只有显式传入 ipv6 叠加文件时才追加 [::] 绑定。
    // 主文件里端口写死 0.0.0.0，所以没有叠加文件时只有 IPv4。
    const publishedIPv6 = files.some((f) => /(^|[\\/])docker-compose\.ipv6\.yaml$/.test(f));
    const existed = !!s.container;
    s.container = {
      id: s.container?.id ?? `mock-cid-${project}`,
      running: true,
      networkMode,
      mountSource: root,
      hostPort,
      publishedIPv6,
      composeFiles: files,
      project,
      composeCwd: process.cwd(),
    };
    s.composeUpCalls = (s.composeUpCalls ?? 0) + 1;
    if (forceRecreate) s.forceRecreateCalls = (s.forceRecreateCalls ?? 0) + 1;
    save(s);
    log({ effect: 'compose-up', project, forceRecreate, existed, networkMode, mountSource: root, hostPort, publishedIPv6, files });
    console.log(` Container fakenews-comics  Started (mock, network=${networkMode})`);
    process.exit(0);
  }
  if (sub === 'down') {
    const had = !!s.container;
    const net = `${project}_default`;
    if (had) s.container = null;
    const ni = s.networks.indexOf(net);
    if (ni >= 0) s.networks.splice(ni, 1);
    s.composeDownCalls = (s.composeDownCalls ?? 0) + 1;
    save(s);
    log({ effect: 'compose-down', project, hadContainer: had });
    process.exit(0);
  }
  log({ effect: 'compose-other', project, sub });
  process.exit(0);
}

log({ effect: 'other', cmd });
process.exit(0);
