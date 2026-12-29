// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { sessionFilePath, sidsFilePath, resolveCapturePath, compressCaptureFile, readCaptureText, updateSessionMeta } from '../writer.ts';
import { isSafeSid } from '../session-resolver';
import {
  captureDirBytes, dedupStats, fmtAge, fmtLocalTime, fmtSize, liveCaptures, renderStatus, scanCaptureEntries,
} from './capture-status.ts';
import {
  DEFAULT_KEEP_DAYS, flagValue, formatPruneList, parsePruneArgs, parseSize, removeEntry, selectPrunable, withDiskUsage,
} from './capture-retention.ts';
import { createInterface } from 'node:readline';
import { VERSION, VERSION_DISPLAY } from '../version.ts';
import { redactString } from '../redactor.ts';
import { parseOpencodeProvider, readAuthProvidersFromFile, readCustomProvidersFromInlineConfig, readCustomProvidersFromRoots, readInlineConfigContent, resolveProviderIds, opencodeConfigRoots, readModelsDevUpstreams } from './opencode-providers';
import { codexAuthPath } from './codex-providers';
import { parseCodexSubcommands } from './codex-args';
import { discoverCodexCapture, applyCodexCapture, type CodexCaptureDiscovery } from './codex-overrides';
import { loopbackNoProxy } from './child-env';
import { resolveTsxLoader } from './tsx-launcher';
import { parseArgs, type AgentProfile } from './cpx-args';
import { claudeConfigDir } from './agent-upstream';
import { resolveProxyUpstreams, primaryUpstream, type ProxyUpstreams, type ClaudeAuthConfig } from './agent-upstream';
import { ensureCompletionInstalled, runCompleteMain } from './cpx-complete';
import { sweepLeakedPlaceholders } from './cpx-scratch';
import { findProxyProcs, dedupePairs, isOrphanedProc, type ProxyProc } from './proxy-procs';
import { resolveInsightBase } from './insight-discovery';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROXY_PKG = path.resolve(__dirname, '..', '..');
const PROXY_SERVER = path.join(PROXY_PKG, 'src', 'server.ts');
const TSX_LOADER = resolveTsxLoader(__filename);
const PROXY_DIR = process.env.CONTEXT_PROXY_DIR ?? path.join(os.homedir(), '.context-insight', 'proxy');
const CPX_CONFIG_FILE = path.join(path.dirname(PROXY_DIR), 'cpx-config.json');

interface CpxConfig {
  /** 注入压缩：记录 jsonl 时把重复的注册表/skills 注入替换为 [已压缩] 标记。默认关闭。 */
  dedupInjection: boolean;
  /** 抓取目录的占用上限（字节）。会话结束时超过上限就从最旧的会话开始删，只动超过
   *  keepDays 天的会话。不设时不自动删。 */
  maxCaptureBytes: number | null;
  /** 自动清理时，最近这么多天内的会话不删。默认 7。 */
  keepDays: number;
}

function loadCpxConfig(): CpxConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(CPX_CONFIG_FILE, 'utf-8'));
    return {
      dedupInjection: raw.dedupInjection === true,
      maxCaptureBytes: typeof raw.maxCaptureBytes === 'number' && raw.maxCaptureBytes > 0 ? raw.maxCaptureBytes : null,
      keepDays: typeof raw.keepDays === 'number' && raw.keepDays >= 0 ? raw.keepDays : DEFAULT_KEEP_DAYS,
    };
  } catch {
    return { dedupInjection: false, maxCaptureBytes: null, keepDays: DEFAULT_KEEP_DAYS };
  }
}

function saveCpxConfig(cfg: CpxConfig): void {
  fs.mkdirSync(path.dirname(CPX_CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CPX_CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n');
}

function runConfig(args: string[]): void {
  const cfg = loadCpxConfig();
  if (args[0] === 'dedup' && (args[1] === 'on' || args[1] === 'off')) {
    cfg.dedupInjection = args[1] === 'on';
    saveCpxConfig(cfg);
    console.log(`dedup injection : ${cfg.dedupInjection ? 'on' : 'off'}  (已写入 ${CPX_CONFIG_FILE})`);
    return;
  }
  if (args[0] === 'max-size' && args.length >= 2) {
    if (args[1] === 'off') {
      cfg.maxCaptureBytes = null;
    } else {
      const b = parseSize(args[1]);
      if (b == null || b <= 0) { console.error(`写法像这样：cpx config max-size 5GB（或 off 关闭），收到：${args[1]}`); process.exit(2); }
      cfg.maxCaptureBytes = b;
    }
    saveCpxConfig(cfg);
    console.log(`max-size        : ${cfg.maxCaptureBytes == null ? 'off' : fmtSize(cfg.maxCaptureBytes)}  (会话结束时抓取目录超过上限就自动清理超过 ${cfg.keepDays} 天的会话；已写入 ${CPX_CONFIG_FILE})`);
    return;
  }
  if (args[0] === 'keep-days' && args.length >= 2) {
    const n = Number(args[1]);
    if (!Number.isInteger(n) || n < 0) { console.error(`keep-days 要是非负整数（天），收到：${args[1]}`); process.exit(2); }
    cfg.keepDays = n;
    saveCpxConfig(cfg);
    console.log(`keep-days       : ${cfg.keepDays}  (自动清理不动最近这么多天内的会话；已写入 ${CPX_CONFIG_FILE})`);
    return;
  }
  if (args.length === 0) {
    console.log(`config file     : ${CPX_CONFIG_FILE}`);
    console.log(`max-size        : ${cfg.maxCaptureBytes == null ? 'off' : fmtSize(cfg.maxCaptureBytes)}  (cpx config max-size 5GB 设置上限，off 关闭；会话结束时检查)`);
    console.log(`keep-days       : ${cfg.keepDays}  (cpx config keep-days 7；自动清理不动最近这么多天内的会话)`);
    console.log(`dedup injection : ${cfg.dedupInjection ? 'on' : 'off'}   (cpx config dedup on|off 切换，热生效；压缩仅作用于捕获记录，不改动转发)`);
    return;
  }
  console.error('用法: cpx config [dedup on|off | max-size <大小>|off | keep-days <天>]');
  process.exit(2);
}
// 发现契约（env → 用户级端口登记 → 21025 兜底）：多人服务器上每人各自端口
// 零配置对准自己的实例；IT 用 CONTEXT_CPX_INSIGHT_BASE 指 mock insight
const INSIGHT_BASE = resolveInsightBase();

const USAGE = `cpx ${VERSION_DISPLAY} — agent↔模型明文捕获代理编排器

用法：
  cpx <agent-cmd> [args...]              例: cpx claude / cpx codex / cpx cannbot / cpx dsh
  cpx --agent <claude|opencode|cannbot|codex|dsh|openai|generic> -- <cmd> [args]
  cpx list                              列出全部捕获会话文件（按时间降序，只读）
  cpx status [--watch[=秒]] [--kill [--all]]
                                        查看抓取状态：正在抓哪些会话、各写了多少、最近 8 个抓取和磁盘占用。
                                        --watch 每 2 秒刷新一次（--watch=5 改为每 5 秒），Ctrl+C 退出；
                                        --kill 清理孤儿 proxy（父进程已死的泄漏实例），--all 连活跃会话一起清
  cpx list [--project <目录关键字>]      列出抓取会话（按时间降序，只读）；--project 只看某个项目目录下的
  cpx prune --days <天> | --max-size <大小> [--imported-only] [--dry-run] [--yes]
                                        清理抓取文件：--days 删超过这么多天没改过的；--max-size 在总占用超过上限时
                                        从最旧的删起。只删已压缩归档、没有代理在写的会话；先列出来确认后再删，
                                        --dry-run 只列不删；--imported-only 只删已经导入 insight 的
  cpx config [dedup on|off | max-size <大小>|off | keep-days <天>]
                                        查看/配置：注入压缩（默认 off，热生效）；max-size 抓取目录占用上限，
                                        会话结束时超过就自动清理（只动超过 keep-days 天的会话，默认 7 天）
  cpx completion [bash|zsh] [--install]  打印/安装 Tab 补全脚本（首次运行已自动装配，此处为手动修复入口；agent 命令之后不越界）
  cpx --version | -v                     版本号 + 生效代码路径（多仓共存时确认当前副本）
  cpx --help | -h                        本帮助

cpx 保留参数（被 cpx 拦截消费，不透传 agent）：--agent 及若干历史保留 flag；
其余参数原样转发。

在原有 claude / opencode 命令前加 cpx，其他使用完全无变化。捕获无需 insight：
agent 退出后自动压缩归档；insight 在运行则自动导入并开浏览器，否则保留捕获
（\`cpx list\` 查看，导入走 insight：Web UI「Import Session → JSONL」选
\`~/.context-insight/proxy/\` 目录）。安装：npm install -g context-cpx，或在本仓源码目录执行 ./install.sh。`;

function log(msg: string): void { console.error(`[cpx-cli] ${msg}`); }

// Fast single-shot probe (localhost connection-refused is instant) — used to
// decide opportunistic import at capture exit and for the startup info line.
// Never starts insight: capture must work standalone.
async function insightUp(): Promise<boolean> {
  try {
    const r = await fetch(`${INSIGHT_BASE}/api/observe/data?pageSize=1`, { signal: AbortSignal.timeout(1500) });
    return r.ok || r.status < 500;
  } catch { return false; }
}

interface SessionProxy {
  port: number;
  child: ChildProcess;
  stop: () => void;
}

function startSessionProxy(sid: string, upstreams: ProxyUpstreams): Promise<SessionProxy> {
  fs.mkdirSync(PROXY_DIR, { recursive: true });
  // 会话代理以 node --import <tsx loader> 起 TS 源码：loader 从本文件位置标准
  // 解析（bin/cpx.mjs 同款纪律——npm i -g 嵌套 / 用户项目安装 hoist 提升两布局
  // 都命中，不再硬编码 <pkg>/node_modules/.bin/tsx——hoist 布局下该路径不存在，
  // 回落 npx 会从 registry 现场下载 tsx，网络依赖且慢）；解析失败才回落 npx。
  return new Promise((resolve, reject) => {
    const child = spawn(
      TSX_LOADER ? process.execPath : 'npx',
      TSX_LOADER ? ['--import', TSX_LOADER, PROXY_SERVER] : ['tsx', PROXY_SERVER],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: PROXY_PKG,
        detached: true,
        env: {
          ...process.env,
          CONTEXT_PROXY_PORT: '0',
          CONTEXT_PROXY_SESSION_ID: sid,
          CONTEXT_PROXY_CWD: process.cwd(),
          CONTEXT_PROXY_ANTHROPIC_UPSTREAM: upstreams.anthropic.upstream,
          CONTEXT_PROXY_OPENAI_UPSTREAM: upstreams.openai.upstream,
          CONTEXT_PROXY_RESPONSES_UPSTREAM: upstreams.responses.upstream,
          CONTEXT_PROXY_PROVIDER_UPSTREAMS: JSON.stringify(upstreams.providerUpstreams),
        },
      });
    let port = 0;
    const onPort = (p: number) => {
      if (port || !p) return;
      port = p;
      const stop = () => { try { child.kill('SIGTERM') ; } catch { /* */ } };
      resolve({ port, child, stop });
    };
    child.stdout?.on('data', (d: Buffer) => {
      const s = d.toString();
      const m = s.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) onPort(parseInt(m[1]));
    });
    child.stderr?.on('data', (d: Buffer) => process.stderr.write(d));
    const timer = setTimeout(() => {
      if (!port) reject(new Error('cpx proxy did not report a port within 30s'));
    }, 30000);
    child.on('exit', () => { clearTimeout(timer); if (!port) reject(new Error('context-cpx exited before reporting a port')); });
  });
}

interface LaunchPlan {
  env: Record<string, string>;
  // 完整 agent 启动参数（含 agentArgs）。原 extraArgs 前缀模型改为全量：
  // opencode 2.x 的 --standalone 必须按"子命令前/后"位置插入，前缀模型装不下。
  args: string[];
}

// opencode stores provider credentials in auth.json (XDG data dir). Its keys
// are the provider ids opencode knows (alibaba-cn, zhipuai-coding-plan, ...).
// opencode's provider baseURLs are BUILT-IN to the binary — not in auth.json,
// not in opencode.json — so the only way to redirect opencode to the proxy is
// OPENCODE_CONFIG_CONTENT, and cpx must know which provider id(s) to override.
// 自定义 provider（用户 opencode.json[c] provider 段，如私有 AI 网关）的
// 发现/upstream 解析在 opencode-providers.ts（纯函数模块）。
function opencodeDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME;
  return xdg ? path.join(xdg, 'opencode') : path.join(os.homedir(), '.local', 'share', 'opencode');
}

// opencode 缓存目录（XDG 感知）：1.x 时代 models.dev catalog 的扁平缓存
// （models.json）落在这里；2.x 改存 opencode.db 的 kv 表，但新旧版本混装
// 的机器上该文件仍可能存在且新鲜（readModelsDevUpstreams 的第三来源）。
function opencodeCacheDir(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  return xdg ? path.join(xdg, 'opencode') : path.join(os.homedir(), '.cache', 'opencode');
}

// 收集 opencode 的可调用 provider 候选（模块级缓存：auth.json / 用户配置
// 在 cpx 单次运行生命周期内不变）：
//   auth   = auth.json 的 provider keys（官方凭据存储）
//   custom = 用户 opencode.json[c] 的自定义 provider（id → 真实上游 baseURL，
//            客户现场 ses_fa840cd30ffe：gateway/glm-5.3 只在配置里定义，
//            auth.json 看不见 → 修复前整个会话直连 volceapi、捕获 0 字节）
function collectOpencodeProviders(): { auth: string[]; custom: Record<string, string> } {
  if (!collectedProviders) {
    collectedProviders = {
      auth: readAuthProvidersFromFile(path.join(opencodeDataDir(), 'auth.json')),
      custom: {
        ...readCustomProvidersFromRoots(opencodeConfigRoots()),
        // 调用方写好的内联配置优先于配置文件（与 opencode 自身对 OPENCODE_CONFIG_CONTENT 的优先级一致）
        ...readCustomProvidersFromInlineConfig(),
      },
    };
  }
  return collectedProviders;
}
let collectedProviders: { auth: string[]; custom: Record<string, string> } | null = null;

// Resolve the provider ids to override via OPENCODE_CONFIG_CONTENT:
// -m <provider>/<model> → just that one (precise); otherwise:
//   auth.json keys ∪ 用户配置自定义 provider keys（交互式 `cpx opencode`
//   不知道运行时选哪个模型，可调用的一并重定向）
//   cannbot → 再并入内建 cannbot provider（默认模型走它）
// Empty = misconfiguration（仅 opencode 可能；cannbot 恒含内建项）。
function resolveProviderIdsFor(profile: AgentProfile, agentArgs: string[]): string[] {
  const { auth, custom } = collectOpencodeProviders();
  return resolveProviderIds({
    // 调用点只在 opencode/cannbot 分支进来；其余 profile 不达此处
    profile: profile === 'cannbot' ? 'cannbot' : 'opencode',
    agentArgs,
    authProviders: auth,
    customProviders: custom,
  });
}

// claude 原生转录：claude 配置根下的 projects/<cwd-slug>/<session-id>.jsonl。
// 捕获 sid 即 claude 的真实 session id（header 路由），文件名精确同名；slug
// 规则 = cwd 非字母数字全部转 '-'（claude-code 约定）。转录根锚定
// claudeConfigDir（CLAUDE_CONFIG_DIR 感知——harness 重定位配置时 cpx 跟着
// 子进程的宇宙走，作用域同构）。候选不存在时全 projects 目录扫一遍兜底
// （agent 内部切换过 cwd 的场景）。
function claudeNativeLogPath(sid: string): string | null {
  const base = path.join(claudeConfigDir(process.env, os.homedir()), 'projects');
  const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
  const candidate = path.join(base, slug, `${sid}.jsonl`);
  if (fs.existsSync(candidate)) return candidate;
  try {
    for (const d of fs.readdirSync(base)) {
      const p = path.join(base, d, `${sid}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch { /* */ }
  return null;
}

// opencode ≥1.17 会话统一存单一 sqlite（opencode.db），无 per-session
// 转录文件；运行日志在 log/ 下。
function opencodeNativePaths(): string {
  const dir = opencodeDataDir();
  return `${path.join(dir, 'opencode.db')} · ${path.join(dir, 'log', 'opencode.log')}`;
}

// Resolve the opencode binary path (follow symlinks to the real .exe). opencode
// is on PATH (cpx spawns it as `opencode`); we need the real file to scan for
// built-in provider baseURLs. Returns null if not resolvable.
function opencodeBinaryPath(): string | null {
  try {
    const r = spawnSync('sh', ['-c', 'command -v opencode'], { encoding: 'utf-8' });
    const p = (r.stdout || '').trim();
    if (!p || !fs.existsSync(p)) return null;
    return fs.realpathSync(p);
  } catch { return null; }
}

// cannbot 内建 provider 的网关上游解析链（docs/CANNBOT-DESIGN.md §5.1）：
//   用户全局 config 的 provider.cannbot.options.baseURL（/connect 写入；
//   私有化网关部署可自助改，cannbot/opencode 两个 config 根都尝试）。
//   未配置 → null：不再内置公网默认网关（公共化决策——网关地址属于部署
//   环境，不随包分发），调用方 fail-fast 并给出配置指引。
function cannbotGatewayUpstream(): string | null {
  // 与自定义 provider 同一读取链（readCustomProvidersFromRoots：双根 +
  // .json/.jsonc 双形态）——jsonc 注释不再直接 parse 失败
  return collectOpencodeProviders().custom['cannbot'] ?? null;
}

// Resolve each provider's real upstream baseURL by scanning the opencode
// binary with `strings`. opencode's provider registry embeds, per provider:
//   id:"<pid>",env:[...],npm:"...",api:"<baseURL>"
// The api URL is the OpenAI-compatible base opencode would call WITHOUT the
// proxy. This is READ from the user's own installed binary (not fabricated),
// so cpx can forward to the correct upstream per provider — fully transparent,
// no CONTEXT_PROXY_OPENAI_UPSTREAM env needed for known providers. Returns
// {providerId: baseURL} for the requested ids that were found in the binary.
// cannbot 的内建 cannbot provider 是代码常量、不在注册表形态里 → 二进制扫描
// 必然 miss，改走 cannbotGatewayUpstream() 解析链。
// 自定义 provider（用户 opencode.json[c] 定义）不在二进制里 → upstream 从
// 配置本体读（collectOpencodeProviders().custom），且配置优先于二进制扫描
// 结果 —— 与 opencode 自身配置优先级一致（用户配置覆盖内建 provider 默认）。
function discoverProviderUpstreams(providerIds: string[]): Record<string, string> {
  const bin = opencodeBinaryPath();
  const custom = collectOpencodeProviders().custom;
  const out: Record<string, string> = {};
  if (providerIds.includes('cannbot')) {
    const gateway = cannbotGatewayUpstream();
    if (gateway) out['cannbot'] = gateway;
  }
  if (bin && providerIds.length > 0) {
    // One `strings` pass (~1s for a 167MB binary); grep -o extracts every
    // provider block as its own line, then we pair id↔api per line.
    const quotedBin = `'${bin.replace(/'/g, `'\\''`)}'`;
    const r = spawnSync('sh', ['-c',
      `strings -n 8 ${quotedBin} | grep -oaE 'id:"[^"]*",env:\\[[^]]*\\],npm:"[^"]*",api:"[^"]*"'`,
    ], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
    const all: Record<string, string> = {};
    for (const line of (r.stdout || '').split('\n')) {
      const idM = line.match(/id:"([^"]+)"/);
      const apiM = line.match(/api:"([^"]+)"/);
      if (idM && apiM) all[idM[1]] = apiM[1];
    }
    for (const id of providerIds) if (all[id]) out[id] = all[id];
  }
  // opencode 2.x：内建 provider 注册表移出二进制（上面的 strings 扫描必
  // miss），从 models.dev catalog 的磁盘缓存补齐（opencode.db kv → raw
  // 扫描 → legacy models.json，详见 opencode-providers.ts）。1.x 不受影响
  // （strings 已命中，catalog 只补缺；二进制才是被 spawn 的权威源，先到先得）。
  const missing = providerIds.filter((id) => !out[id]);
  if (missing.length > 0) {
    const catalog = readModelsDevUpstreams({ dataDir: opencodeDataDir(), cacheDir: opencodeCacheDir() });
    if (catalog) for (const id of missing) if (catalog[id]) out[id] = catalog[id];
  }
  // 自定义 provider 的 upstream 从配置本体叠加（配置优先于二进制结果）
  for (const id of providerIds) if (custom[id]) out[id] = custom[id];
  return out;
}

// ── opencode 2.x 客户端-服务端架构隔离（--standalone 特性探测）──
//
// opencode 2.x 起 TUI 只是客户端：默认经 ~/.local/state/opencode/service.json
// 发现并连接常驻的共享后台服务，LLM 调用由服务进程发出——它不在 cpx 的子
// 进程树内，读不到注入的 OPENCODE_CONFIG_CONTENT，流量直连上游、捕获 0 字节
// （实测 ses_f13dcb27：会话落入共享服务的数据根，cpx 代理零流量）。只有本机
// 恰无热服务时才碰巧走"客户端自建服务"的继承路径，故 2.x 上几乎必然失败。
// --standalone 让客户端改用随自身进程树起的私有服务（serve 引导实测：数据根
// 跟随进程 env），注入恢复生效；退出干净，且不写 service.json（不劫持共享
// 服务的注册，实测确认）。
//
// 1.x（及未跟进该架构的 fork）不认识此 flag，未知 flag 会让 opencode 打印
// help 直接退出（零捕获，见 cpx-args.ts 的先例注释）——必须探测后追加，
// 绝不无条件注入；探测失败一律视为"不支持"（方向安全：退化为 1.x 现状）。
//
// flag 位置敏感（opencode 解析器按位置归属 flag，实测 2.0.18）：
//   opencode --standalone / --standalone <dir>   ✓ 根位置（TUI 默认命令）
//   opencode run --standalone …                  ✓ 子命令后
//   opencode --standalone run …                  ✗ Unrecognized flag
//
// help 判定必须用行首锚定的定义行（^\s*--standalone\b）：每个子命令的
// --print-logs 描述都提到 "(server logs require --standalone)"，朴素包含
// 匹配会把 serve/auth/session 误判为支持（实测仅 root/run/mini/api/models
// 真支持）。
// 行首锚定的定义行判定：只允许行内缩进（[ \t] 不跨行），且 flag 名后不能
// 跟字词/连字符（防 --standalone-mode 之类误命中）。
const STANDALONE_FLAG_RE = /^[ \t]*--standalone(?![\w-])/m;
const HELP_PROBE_TIMEOUT_MS = 15_000;

const rootHelpCache = new Map<string, string | null>();
const subHelpCache = new Map<string, string | null>();

// <agentCmd> [args…] --help 的探测结果（按进程缓存）。失败/非零退出 → null。
function probeHelp(agentCmd: string, args: string[], cache: Map<string, string | null>, cacheKey: string): string | null {
  const hit = cache.get(cacheKey);
  if (hit !== undefined) return hit;
  let text: string | null = null;
  try {
    const r = spawnSync(agentCmd, [...args, '--help'], { encoding: 'utf-8', timeout: HELP_PROBE_TIMEOUT_MS });
    if (r.status === 0) text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  } catch { text = null; }
  cache.set(cacheKey, text);
  return text;
}

// help 的 SUBCOMMANDS 段解析（"  run    Run OpenCode with a message" →
// {"run"}；"  upgrade, update    …" 的别名逐个入集）。缩进但不匹配的行视为
// 描述折行跳过，顶格行（下一节标题）终止。解析不出（无该段/零条目）返回
// null——调用方据此放弃注入（宁可不捕获，不打坏启动）。
function parseSubcommandNames(help: string | null): Set<string> | null {
  if (!help) return null;
  const lines = help.split('\n');
  const idx = lines.findIndex((l) => l.trim() === 'SUBCOMMANDS');
  if (idx < 0) return null;
  const names = new Set<string>();
  for (let i = idx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (!line.startsWith(' ')) break; // 顶格 = 下一节（GLOBAL FLAGS 等）
    const m = line.match(/^\s+([\w][\w,-]*(?:,\s*[\w][\w,-]*)*)\s{2,}/);
    if (!m) continue; // 缩进但不匹配 = 描述折行
    for (const n of m[1].split(/\s*,\s*/)) names.add(n);
  }
  return names.size > 0 ? names : null;
}

// opencode 系启动参数的 --standalone 注入。返回完整的最终 agentArgs：
//   空参 / 根 flag 开头（-s/--continue…）→ TUI 默认命令，根位置前置
//   子命令开头（run/mini…）→ 紧跟子命令后插入；该子命令不支持则不注入
//   目录位置参数 → 根位置前置（实测 flag 先于位置参数可解析）
//   子命令集合解析不出 → 一律不注入（fail-safe）
function withStandalone(agentCmd: string, agentArgs: string[]): string[] {
  // 用户已显式传入该 flag：原样返回（不重复注入，启动日志的"已注入"判断
  // 也以 args 是否含该 flag 为准，语义保持真值）
  if (agentArgs.includes('--standalone')) return agentArgs;
  const rootHelp = probeHelp(agentCmd, [], rootHelpCache, agentCmd);
  const rootSupported = rootHelp !== null && STANDALONE_FLAG_RE.test(rootHelp);
  const first = agentArgs[0];
  if (first === undefined || first.startsWith('-')) {
    return rootSupported ? ['--standalone', ...agentArgs] : agentArgs;
  }
  const subcommands = parseSubcommandNames(rootHelp);
  if (subcommands === null) return agentArgs;
  if (!subcommands.has(first)) {
    return rootSupported ? ['--standalone', ...agentArgs] : agentArgs;
  }
  const subHelp = probeHelp(agentCmd, [first], subHelpCache, `${agentCmd}\0${first}`);
  return subHelp !== null && STANDALONE_FLAG_RE.test(subHelp)
    ? [first, '--standalone', ...agentArgs.slice(1)]
    : agentArgs;
}

function buildLaunch(profile: AgentProfile, proxyPort: number, claude: ClaudeAuthConfig, agentArgs: string[] = [], agentCmd = '', codexDiscovery: CodexCaptureDiscovery | null = null): LaunchPlan {
  // Per-session port: no sid encoded in URL path. The proxy pins sid via env,
  // so base_url is a clean host (survives SDK URL normalization).
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  switch (profile) {
    case 'claude': {
      // Process-scoped override via `claude --settings`. Does NOT touch
      // ~/.claude/settings.json — when this process exits, the override is gone,
      // so a subsequent plain `claude` is unaffected even if cpx-cli crashes.
      const settingsEnv: Record<string, string> = {
        ANTHROPIC_BASE_URL: proxyUrl,
      };
      if (claude.apiKey) settingsEnv.ANTHROPIC_API_KEY = claude.apiKey;
      if (claude.model) settingsEnv.ANTHROPIC_MODEL = claude.model;
      return {
        env: {},
        args: ['--settings', JSON.stringify({ env: settingsEnv }), ...agentArgs],
      };
    }
    case 'opencode':
    case 'cannbot': {
      // Process-scoped override via OPENCODE_CONFIG_CONTENT (inline runtime
      // config, precedence tier 6 — above project/global config). Symmetric to
      // claude's `--settings`: only this process is affected, exit = clean,
      // ~/.config/opencode/ is never touched.
      //
      // opencode's provider baseURLs are BUILT-IN (e.g. alibaba-cn → dashscope),
      // NOT read from OPENAI_BASE_URL — verified via `opencode debug config`.
      // So we override baseURL per provider via OPENCODE_CONFIG_CONTENT.
      // cannbot（opencode 系 fork，docs/CANNBOT-DESIGN.md）机制相同：内建 cannbot
      // provider + auth.json 项一并覆盖。
      //
      // Per-provider path-prefix routing: baseURL is set to
      // http://<proxy>/<providerId>/ (trailing slash). opencode/ai-sdk appends
      // the model path AFTER the baseURL's path (verified: yields
      // POST /<providerId>/chat/completions), so the prefix survives SDK URL
      // normalization and the proxy routes each request to that provider's real
      // upstream (discovered from the opencode binary). This is fully
      // transparent — no CONTEXT_PROXY_OPENAI_UPSTREAM needed — and supports
      // multiple providers with different upstreams in one session.
      // Caller validates the list is non-empty before starting the proxy
      // (cannbot 恒非空：内建 cannbot 项保底).
      const providerIds = resolveProviderIdsFor(profile, agentArgs);
      // 调用方已经写好的内联配置原样保留（provider 的 npm / apiKey / models、MCP 等），
      // 只把本次要捕获的 provider 的 baseURL 改成代理地址；没有内联配置时才从空对象开始。
      const inline = readInlineConfigContent();
      const config: Record<string, unknown> = inline ? structuredClone(inline) : {};
      const provider: Record<string, unknown> = { ...((config.provider as Record<string, unknown> | undefined) ?? {}) };
      for (const id of providerIds) {
        const existing = (config.provider as Record<string, unknown> | undefined)?.[id];
        const options = (existing as { options?: Record<string, unknown> } | undefined)?.options;
        provider[id] = { ...(existing as Record<string, unknown> | undefined), options: { ...options, baseURL: `${proxyUrl}/${id}/` } };
      }
      config.provider = provider;
      // 2.x 必须 --standalone（私有服务）才能让上面的注入落到真正发 LLM 调用
      // 的进程上；1.x 无此 flag，探测后按位置规则注入（见 withStandalone）。
      return { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }, args: withStandalone(agentCmd, agentArgs) };
    }
    case 'codex': {
      // codex 捕获注入的组合层（发现/归并/注入构造全部收在 codex-overrides.ts
      // 纯函数模块——本文件顶层执行 main()，UT 无法直接 import）。架构原则
      // 与 #156 根因（配置作用域失配 → base_url-only 注入在隔离 CODEX_HOME
      // 的子进程里就地新建无 name 残缺条目 → codex 0.169 加载校验崩溃）见
      // 该模块头注：作用域同构 / 配置层同构（argv -c 层）/ 注入自足 / 改写
      // 优于竞争。cpx 永不改动用户的活跃 provider 选择。
      const subcommands = parseCodexSubcommands(probeHelp(agentCmd, [], rootHelpCache, agentCmd));
      if (!codexDiscovery) throw new Error('codex profile requires codexDiscovery (discoverCodexCapture)');
      return {
        env: {},
        args: applyCodexCapture({
          proxyUrl,
          agentArgs,
          subcommands,
          discovery: codexDiscovery,
          hasOpenaiApiKey: !!process.env.OPENAI_API_KEY,
        }),
      };
    }
    case 'dsh':
      // dsh（DeepSeek Harness）默认模型出口就是 Anthropic Messages 协议，
      // 根地址由显式 baseURL 或 $DEEPSEEK_BASE_URL 决定（显式优先）。这里用
      // 环境变量把根地址指向 proxy → dsh 发 POST /v1/messages，proxy 按
      // anthropic 协议捕获。注意：profile 若显式配置 baseURL 会盖过本覆盖。
      return { env: { DEEPSEEK_BASE_URL: proxyUrl }, args: agentArgs };
    case 'openai':
    case 'generic':
      return { env: { OPENAI_BASE_URL: proxyUrl }, args: agentArgs };
  }
}

// NO_PROXY 值的计算在 child-env.ts（纯函数模块——本文件顶层执行 main()，
// UT 无法直接 import）。

function openBrowser(url: string): void {
  // 测试环境熔断（结构性防弹窗）：vitest worker 及其全部子进程（wrapper →
  // agent）继承 VITEST env；显式 kill-switch 优先。PATH 桩方案对 WSL 的
  // cmd.exe 分支结构性无效（绝对路径 exec，PATH 拦不住——实测 autoupload
  // e2e 三场景真弹浏览器，2026-09-22）
  if (process.env.CONTEXT_NO_BROWSER || process.env.VITEST) return;
  try {
    if (fs.existsSync('/proc/version') && fs.readFileSync('/proc/version', 'utf-8').toLowerCase().includes('microsoft')
        && fs.existsSync('/mnt/c/Windows/System32/cmd.exe')) {
      spawnSync('/mnt/c/Windows/System32/cmd.exe', ['/c', 'start', url], { stdio: 'ignore' });
    } else if (process.platform === 'darwin') {
      spawnSync('open', [url], { stdio: 'ignore' });
    } else {
      spawnSync('xdg-open', [url], { stdio: 'ignore' });
    }
  } catch { /* best-effort */ }
}

async function triggerIngest(sid: string, jsonlPath: string): Promise<{ imported: boolean; query: string | null } | null> {
  try {
    const r = await fetch(`${INSIGHT_BASE}/api/ingest/import-file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'claude-jsonl', sessionId: sid, filePath: jsonlPath }),
      signal: AbortSignal.timeout(120000),
    });
    if (!r.ok) { log(`ingest failed: HTTP ${r.status} ${await r.text()}`); return null; }
    return (await r.json()) as { imported: boolean; query: string | null };
  } catch (e) {
    log(`ingest error: ${String(e)}`);
    return null;
  }
}

async function probeUrl(url: string, ms: number): Promise<boolean> {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(ms) }); return r.ok || r.status < 500; } catch { return false; }
}

function fmtAge(s: number | null): string {
  if (s == null || !Number.isFinite(s)) return '-';
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// SIGTERM first, grace period, then SIGKILL stragglers.
async function killProcs(pids: number[]): Promise<void> {
  for (const pid of pids) { if (isAlive(pid)) { try { process.kill(pid, 'SIGTERM'); } catch { /* */ } } }
  await new Promise(r => setTimeout(r, 1500));
  for (const pid of pids) { if (isAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* */ } } }
}

// ── `cpx status` — 抓取状态（单次输出，或 --watch 持续刷新）──────────────
// 文件的扫描、正在抓取的判定和排版都在 capture-status.ts；这里只负责取数和
// 刷新循环。持续刷新时每轮重新探测代理进程（会话随时开始和结束），insight
// 是否在线只在启动时探一次。

const WATCH_DEFAULT_SEC = 2;

function parseWatch(flags: string[]): { watch: boolean; intervalSec: number } {
  const f = flags.find(x => x === '--watch' || x === '-w' || x.startsWith('--watch='));
  if (!f) return { watch: false, intervalSec: WATCH_DEFAULT_SEC };
  const eq = f.indexOf('=');
  if (eq < 0) return { watch: true, intervalSec: WATCH_DEFAULT_SEC };
  const n = Number(f.slice(eq + 1));
  if (!Number.isFinite(n) || n < 1) {
    console.error(`--watch 的间隔要是不小于 1 的秒数，收到：${f.slice(eq + 1)}`);
    process.exit(2);
  }
  return { watch: true, intervalSec: n };
}

async function runStatus(opts: { kill?: boolean; all?: boolean; watch?: boolean; intervalSec?: number } = {}): Promise<void> {
  let proxies = dedupePairs(findProxyProcs());

  if (opts.kill) {
    // env 标记模型下 sid 恒非空：孤儿 = 父进程已死（cpx-cli 退出后泄漏的
    // proxy，重挂 init）——见 proxy-procs.ts isOrphanedProc
    const targets = opts.all ? proxies : proxies.filter(p => isOrphanedProc(p, isAlive));
    const spared = proxies.length - targets.length;
    if (!targets.length) {
      console.log(`kill: nothing to ${opts.all ? 'kill (no proxy procs)' : 'kill (no stale orphans)'}`);
    } else {
      const label = opts.all ? 'proxy process(es)' : 'stale orphan(s)';
      console.log(`kill: terminating ${targets.length} ${label} (spared ${spared} live session(s)) ...`);
      await killProcs(targets.map(t => t.pid));
      const remaining = dedupePairs(findProxyProcs());
      console.log(`  done. ${remaining.length} still running.`);
    }
    proxies = dedupePairs(findProxyProcs());
  }

  const insightUp = await probeUrl(`${INSIGHT_BASE}/api/observe/data?pageSize=1`, 1500);
  const dedupOn = loadCpxConfig().dedupInjection;
  const dedupOf = (file: string) => dedupStats(file, readCaptureText);
  let prevSizes = new Map<string, number>();
  let tick = 0;

  for (;;) {
    const live = liveCaptures(proxies, Date.now(), prevSizes);
    prevSizes = new Map(live.flatMap(c => c.files.map(f => [path.join(PROXY_DIR, f.file), f.size] as const)));
    const text = renderStatus({
      insightUp, insightBase: INSIGHT_BASE, dir: PROXY_DIR, dedupInjection: dedupOn,
      live, entries: scanCaptureEntries(), dirBytes: captureDirBytes(PROXY_DIR),
      tick: opts.watch ? tick : null, now: new Date(),
    }, dedupOf);
    if (!opts.watch) {
      console.log(text);
      return;
    }
    // 清屏后把光标移到左上角再写：每轮输出长度可能不同，不清屏会留下上一轮的尾巴
    process.stdout.write(`\x1b[2J\x1b[H${text}\n`);
    tick += 1;
    await new Promise(r => setTimeout(r, (opts.intervalSec ?? WATCH_DEFAULT_SEC) * 1000));
    proxies = dedupePairs(findProxyProcs());
  }
}

// ── `cpx list` — 抓取会话清单（只读，按最后修改时间降序）──────────────────
// 导入是 insight 的职责（Web UI「Import Session」支持选 proxy 目录扫描；
// 抓取退出时若 insight 在运行则自动导入）。list 只回答「抓了什么」：会话 id
// （= insight 里的 taskId）、大小、框架（cc-session-meta 声明）、子代理数、
// 压缩状态。同一步的明文 / 压缩态合并成一条（明文优先）。

/** `--project <关键字>` 的值：只列出抓取时 agent 的工作目录包含这个关键字的会话。 */
function projectFilterOf(argv: string[]): string | null {
  const v = flagValue(argv, '--project') ?? flagValue(argv, '-p');
  return v == null || v === '' ? null : v;
}

function runList(argv: string[] = []): void {
  const project = projectFilterOf(argv);
  const all = scanCaptureEntries();
  const entries = project == null ? all : all.filter(e => e.cwd?.includes(project));
  console.log(`captures dir : ${PROXY_DIR}`);
  if (project != null) console.log(`project      : 工作目录包含「${project}」的会话（${entries.length} / ${all.length}）`);
  if (entries.length === 0) {
    console.log('no captures yet — 用 `cpx <agent-cmd>` 开始第一次抓取（例: cpx claude）');
    return;
  }
  const total = entries.reduce((s, e) => s + e.size, 0);
  console.log(`共 ${entries.length} 个会话 · 合计 ${fmtSize(total)} — 按时间降序\n`);
  console.log('  TIME                 SID                                    SIZE       FRAMEWORK    PROTOCOL   SUB  STATE  FILE');
  for (const e of entries) {
    const fw = (e.framework ?? '-').padEnd(10);
    const proto = (e.protocol ?? '-').padEnd(9);
    const state = e.live ? 'live' : 'rest';
    console.log(
      `  ${fmtLocalTime(e.mt)}  ${(e.sid.length > 38 ? e.sid.slice(0, 37) + '…' : e.sid).padEnd(38)}  ${fmtSize(e.size).padStart(9)}   ${fw}  ${proto}  ${String(e.subagents).padStart(3)}   ${state.padEnd(5)}  ${path.basename(e.file)}`,
    );
  }
  const liveCount = entries.filter(e => e.live).length;
  if (liveCount > 0) console.log(`\n  live = 明文态（抓取进行中 / 还没压缩）；rest = 已压缩成 7z`);
  console.log(`\n导入分析：insight Web UI「Import Session → JSONL」选择上述目录（或单选某个文件）`);
}

// ── `cpx prune` — 清理抓取文件 ────────────────────────────────────────────
// 规则见 capture-retention.ts。这里负责：把要删的会话列出来 → 确认 → 删除。
// 没有终端可交互（比如在脚本里）时必须带 --yes，避免脚本误删。

function liveCaptureSids(): Set<string> {
  const sids = new Set<string>();
  for (const c of liveCaptures(dedupePairs(findProxyProcs()))) {
    if (c.sid) sids.add(c.sid);
    for (const f of c.files) sids.add(f.sid);
  }
  return sids;
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(`${question} [y/N] `, answer => { rl.close(); resolve(/^y(es)?$/i.test(answer.trim())); });
  });
}

async function runPrune(argv: string[]): Promise<void> {
  const parsed = parsePruneArgs(argv);
  if ('error' in parsed) { console.error(parsed.error); console.error('用法: cpx prune [--days <天>] [--max-size <大小>] [--imported-only] [--dry-run] [--yes]'); process.exit(2); }
  const all = withDiskUsage(scanCaptureEntries(), PROXY_DIR);
  const picked = selectPrunable(all, parsed, Date.now(), captureDirBytes(PROXY_DIR), liveCaptureSids());
  console.log(formatPruneList(picked, parsed));
  if (picked.length === 0) return;
  if (parsed.dryRun) { console.log('\n（--dry-run：只列出，没有删除。去掉 --dry-run 并确认后才会删。）'); return; }
  if (!parsed.yes) {
    const ok = await confirm('\n确定删除这些会话的抓取文件吗？删除后无法恢复');
    if (!ok) { console.log('已取消，没有删除任何文件。'); return; }
  }
  let removed = 0;
  let freed = 0;
  for (const p of picked) {
    try { removeEntry(p, PROXY_DIR); removed++; freed += p.bytes; } catch (e) { console.error(`删除失败 ${p.entry.sid}: ${e instanceof Error ? e.message : e}`); }
  }
  console.log(`\n已删除 ${removed} 个会话，腾出 ${fmtSize(freed)}。`);
}

/** 会话结束时的自动清理：设过上限（`cpx config max-size`）且目录超了才动，
 *  只删超过 keep-days 的会话。每删一个都打印出来。 */
function enforceCaptureLimit(): void {
  const cfg = loadCpxConfig();
  if (cfg.maxCaptureBytes == null) return;
  const total = captureDirBytes(PROXY_DIR);
  if (total <= cfg.maxCaptureBytes) return;
  const policy = { olderThanDays: cfg.keepDays, maxBytes: cfg.maxCaptureBytes, importedOnly: false };
  const picked = selectPrunable(withDiskUsage(scanCaptureEntries(), PROXY_DIR), policy, Date.now(), total, liveCaptureSids());
  if (picked.length === 0) {
    log(`抓取目录占用 ${fmtSize(total)} 超过上限 ${fmtSize(cfg.maxCaptureBytes)}，但没有超过 ${cfg.keepDays} 天的可清理会话（cpx status 查看占用）`);
    return;
  }
  log(`抓取目录占用 ${fmtSize(total)} 超过上限 ${fmtSize(cfg.maxCaptureBytes)}，自动清理 ${picked.length} 个会话：`);
  for (const p of picked) {
    try { removeEntry(p, PROXY_DIR); log(`  已删除 ${p.entry.sid}  ${fmtSize(p.bytes)}`); } catch { /* 单个失败不影响其余 */ }
  }
}

async function main(): Promise<void> {
  const sub = process.argv[2];
  if (sub === '-h' || sub === '--help' || sub === 'help') { console.log(USAGE); process.exit(0); }
  if (sub === '--version' || sub === '-v') { console.log(`cpx ${VERSION_DISPLAY} (${PROXY_PKG})`); process.exit(0); }
  // 首次运行一次性装配 Tab 补全（npm 12 起安装脚本不再运行，装配改在这里）。
  // 只排除两条路径：__complete 是 TAB 热路径不碰盘；completion 是用户显式操作
  // 补全（--install 自己会记装配记录）。
  if (sub !== '__complete' && sub !== 'completion') ensureCompletionInstalled();
  if (sub === 'status') {
    const flags = process.argv.slice(3);
    await runStatus({ kill: flags.includes('--kill'), all: flags.includes('--all'), ...parseWatch(flags) });
    return;
  }
  if (sub === 'config') {
    runConfig(process.argv.slice(3));
    return;
  }
  if (sub === 'completion' || sub === '__complete') {
    // 补全引擎共用入口（脚本生成与测试消费同一实现）
    process.exitCode = runCompleteMain(process.argv.slice(2));
    return;
  }
  if (sub === 'list' || sub === 'ls') {
    runList(process.argv.slice(3));
    return;
  }
  if (sub === 'prune') {
    await runPrune(process.argv.slice(3));
    return;
  }
  const { profile, agentCmd, agentArgs } = parseArgs(process.argv);
  if (!agentCmd) {
    console.error(USAGE);
    process.exit(2);
  }

  // Capture is insight-independent: never start insight here. If it happens to
  // be running, the exit path imports + opens the browser (opportunistic);
  // otherwise captures are kept for import via insight's own UI.
  log(`cpx     : ${VERSION_DISPLAY} (${PROXY_PKG})`);
  log(`insight : ${(await insightUp())
    ? `up — 退出后自动导入并开浏览器`
    : 'not running — 捕获独立完成，之后在 insight Web UI「Import Session → JSONL」导入'}`);

  // Validate opencode capture preconditions BEFORE starting the proxy, so a
  // missing provider config exits cleanly instead of starting an orphan proxy
  // that captures nothing (the original "0 capture file" bug). opencode ignores
  // OPENAI_BASE_URL, so without at least one provider to override via
  // OPENCODE_CONFIG_CONTENT, capture is impossible — fail loudly, don't silently
  // fall back to a no-op env override. cannbot 免检：内建 cannbot provider 恒在
  // 覆盖列表里（docs/CANNBOT-DESIGN.md §5.1）。
  if (profile === 'opencode' && resolveProviderIdsFor(profile, agentArgs).length === 0) {
    log('opencode: no provider to override for capture.');
    log('  fix: pass `-m <provider>/<model>` (e.g. -m gateway/glm-5.3),');
    log('        or log into a provider first (`opencode providers login`) so cpx');
    log('        can read its id from auth.json, or define the provider in a');
    log('        project config (opencode.json[c] / .opencode/opencode.json[c]) or');
    log('        ~/.config/opencode/opencode.json[c] (custom provider).');
    log('  (opencode ignores OPENAI_BASE_URL, so cpx cannot capture without an');
    log('   explicit OPENCODE_CONFIG_CONTENT provider override.)');
    process.exit(2);
  }

  // Discover each opencode provider's REAL upstream baseURL by scanning the
  // opencode binary (provider registry embeds api:"<url>"). Forwarded to the
  // proxy as a per-provider map so it routes /<providerId>/… to the right host —
  // fully transparent, no CONTEXT_PROXY_OPENAI_UPSTREAM needed for known providers.
  const opencodeProviderIds = profile === 'opencode' || profile === 'cannbot' ? resolveProviderIdsFor(profile, agentArgs) : [];
  // codex 捕获发现层（作用域同构 + 配置层同构，issue #156 根修）：L1 config
  // 表（CODEX_HOME-aware）∪ L2 argv -c 层（harness 注入的活跃 provider）。
  // 隧道表让网关/自建场景（volcano、deepseek…）可捕获；argv 层让 harness
  // 靠 -c 注入 provider 的场景可捕获（此前结构上看不见 → 直连零捕获）。
  // 归并与注入原则见 codex-overrides.ts 头注。
  const codexDiscovery = profile === 'codex'
    ? discoverCodexCapture(agentArgs, parseCodexSubcommands(probeHelp(agentCmd, [], rootHelpCache, agentCmd)))
    : null;
  // 上游解析单点（镜像契约）：每族解析链与该 agent 自身配置源优先级同构
  // （链序依据与 cpx 级旋钮语义详见 agent-upstream.ts 头注），逐路带
  // source 标注。per-provider 发现（二进制/配置扫描）与 codex 隧道表属
  // 机械层，此处算好注入；单协议链式解析全部收在 agent-upstream.ts。
  const upstreams = resolveProxyUpstreams(profile, {
    opencodeUpstreams: profile === 'opencode' || profile === 'cannbot'
      ? discoverProviderUpstreams(opencodeProviderIds)
      : undefined,
    codexTunnels: codexDiscovery?.tunnelOrigins,
    codexOpenaiBaseUrl: codexDiscovery?.openaiBaseUrl ?? null,
    codexOpenaiBaseUrlSource: codexDiscovery?.openaiBaseUrlSource ?? undefined,
    codexAuthJson: codexAuthPath(process.env, os.homedir()),
  });

  // cannbot 网关 fail-fast：内建 cannbot provider 无上游（未配置
  // provider.cannbot.options.baseURL）时继续启动只会静默直连零捕获，
  // 在此给出明确配置指引后退出。
  if (profile === 'cannbot' && !upstreams.providerUpstreams['cannbot']) {
    console.error('cannbot 网关未配置：请在 cannbot 的全局配置里设置 provider.cannbot.options.baseURL');
    console.error('  （~/.config/cannbot/opencode.json —— 通常由 cannbot /connect 或登录流程写入；');
    console.error('    私有化网关部署请手工填写自己的网关地址）');
    process.exit(1);
  }

  const sid = randomUUID();

  // 启动期扫除泄漏占位（信号击杀/SIGKILL 残留的历史积压）：活运行以 proxy
  // 进程的 CONTEXT_PROXY_SESSION_ID 判定，绝不误清进行中会话；/proc 不可用
  // （macOS）无法判定 liveness 时跳过（信号路径清理已由 handler 覆盖）
  if (fs.existsSync('/proc')) {
    try {
      const livePinned = new Set(dedupePairs(findProxyProcs()).map(p => p.sid).filter((s): s is string => !!s));
      const swept = sweepLeakedPlaceholders(PROXY_DIR, livePinned);
      if (swept > 0) log(`swept ${swept} leaked empty placeholder(s)（Ctrl+C/击杀残留）`);
    } catch { /* best-effort */ }
  }

  // dsh 与 claude 同为 anthropic 协议：只需换上游（链内按 profile 分派，
  // 见 agent-upstream.ts）。框架标签由 emitter 从 wire 自描述判定
  // （body.dsh_session_log），cpx-cli 不必知道具体 agent。
  const sessionProxy = await startSessionProxy(sid, upstreams);
  const jsonlPath = sessionFilePath(sid);
  const { env, args } = buildLaunch(profile, sessionProxy.port, upstreams.claude, agentArgs, agentCmd, codexDiscovery);

  // Ensure the per-session proxy dies with cpx-cli, even on signals. Kill the
  // whole process GROUP (npx → tsx → node server.ts + esbuild grandchild):
  // SIGTERM to the npx wrapper alone leaves the node grandchild alive — it
  // inherits the stdout pipe fd, keeping cpx's event loop from exiting (the
  // "no capture file produced — nothing to import" hang) and accumulating as
  // orphan proxy processes.
  const killProxyGroup = (signal: 'SIGTERM' | 'SIGKILL') => {
    const pid = sessionProxy.child.pid;
    if (pid) { try { process.kill(-pid, signal); } catch { /* group gone */ } }
    if (signal === 'SIGKILL') {
      try { sessionProxy.child.stdout?.destroy(); } catch { /* */ }
      try { sessionProxy.child.stderr?.destroy(); } catch { /* */ }
    }
  };
  // 停代理的唯一出口：SIGTERM → 等代理把进行中的记录写盘并自行退出（代理
  // 侧 SIGTERM 处理见 server.ts shutdownProxy）→ 超过宽限期才 SIGKILL 兜底。
  // 此前信号路径是「SIGTERM 后忙等 800ms 再 SIGKILL」，而代理根本没有信号
  // 处理——等待期间记录早已随进程一起没了。
  const PROXY_STOP_GRACE_MS = 6_000;
  const stopProxy = async (): Promise<void> => {
    const child = sessionProxy.child;
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      killProxyGroup('SIGTERM');
      const timer = setTimeout(() => killProxyGroup('SIGKILL'), PROXY_STOP_GRACE_MS);
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, PROXY_STOP_GRACE_MS + 500))]);
      clearTimeout(timer);
    }
    killProxyGroup('SIGKILL'); // 已退出则是 no-op；仍在则兜底
  };

  // ── 信号：cpx 的退出跟随 agent ──────────────────────────────────────
  // Ctrl+C（终端向前台进程组发 SIGINT）同时到达 cpx 与 agent（代理 detached，
  // 不在该组内）。agent 没有 SIGINT 处理时立即死亡 → 走正常收尾；agent 自己
  // 捕获了 SIGINT 还活着（claude / opencode 等 TUI 用它打断当前轮次）时，
  // 代理必须继续在——它是 agent 的模型入口，停掉等于让 agent 后面的请求
  // 打到已死端口。所以第一拍信号只记下「被中断」，不停任何东西，等 agent
  // 退出后走完整收尾（停代理 → 压缩 → 打标 → 导入）。要立刻结束整个栈
  // （例如从另一个终端 `kill <cpx pid>`，agent 并未收到信号）就再发一次：
  // 第二拍结束 agent 再收尾。
  // npm 启动器（bin/cpx.mjs）会把收到的信号转发给本进程，终端群发的那一拍
  // 本进程会收到两次——间隔极短，按重复丢弃，避免把 TUI 的一次 Ctrl+C 误判
  // 成「再发一次」。
  const SIGNAL_DUPLICATE_WINDOW_MS = 1_000;
  let agentChild: ChildProcess | null = null;
  let agentExited = false;
  let interruptedBy: NodeJS.Signals | null = null;
  let lastSignalAt = 0;
  // agent 已退出、收尾进行中收到信号：跳过导入（可能要等 insight 120s），
  // 捕获已完成压缩、留在盘上
  let skipImport = false;
  let terminateWhenSpawned = false;
  const terminateAgent = (): void => {
    if (agentExited) return;
    if (!agentChild) { terminateWhenSpawned = true; return; }
    const pid = agentChild.pid;
    if (!pid) return;
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ return; }
    setTimeout(() => { if (!agentExited) { try { process.kill(pid, 'SIGKILL'); } catch { /* */ } } }, 1500).unref();
  };
  const signalExitCode = (sig: NodeJS.Signals): number => 128 + (os.constants.signals[sig] ?? 0);
  const onSignal = (sig: NodeJS.Signals): void => {
    const now = Date.now();
    if (now - lastSignalAt < SIGNAL_DUPLICATE_WINDOW_MS) return;
    lastSignalAt = now;
    if (agentExited) {
      skipImport = true;
      log(`${sig}：agent 已退出、收尾进行中——跳过导入，捕获保留在盘上`);
      return;
    }
    if (!interruptedBy) {
      interruptedBy = sig;
      if (sig === 'SIGHUP') {
        // 挂断 = 终端/ssh 断开（内核发给前台进程组，agent 也一并收到）：
        // 与 SIGINT 同一种「等 agent」语义。此前无 handler → Node 默认裸死，
        // 零清理（实测 ssh 掉线杀 cpx，孤儿 claude 后续退出无人收尾）。
        // agent 随挂断而死 → 立即完整收尾；agent 扛过挂断（claude bg-pty-host，
        // 断线可重连）→ cpx 同步存活陪跑，agent 最终退出时仍走完整收尾。
        log('SIGHUP（终端/ssh 挂断）—— 存活等待 agent 退出后走完整收尾（压缩→导入）');
      } else {
        log(`${sig}：等待 agent 退出后走完整收尾（停代理 → 压缩 → 导入）。agent 自行处理了 ${sig} 时 cpx 继续捕获；再发一次 ${sig} 将结束 agent`);
      }
      return;
    }
    log(`${sig}（第二次）：结束 agent 后收尾`);
    terminateAgent();
  };
  // SIGQUIT（Ctrl+\ / kill -QUIT）此前漏注册：Node 对 SIGQUIT 无默认 handler，
  // OS 默认动作直接终止（exit 131，process.on('exit') 不触发），会像旧 SIGHUP
  // 一样裸死——代理/agent 孤儿、压缩导入全丢。与 SIGINT/SIGTERM/SIGHUP 同样
  // 纳入「第一拍等待 agent、第二拍结束 agent」的去重语义（bin/cpx.mjs 本就
  // 转发 SIGQUIT，这里补上对等的 handler）。
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
    process.on(sig, () => onSignal(sig));
  }
  // 挂断后 stdout/stderr 指向已死 pty：后续任何日志写入收到 EIO —— 与 EPIPE
  // 不同，Node 对 stdout 的 EIO 默认不忽略，会以 uncaught error 崩掉孤儿态收尾
  // 流程（真实 pty 挂断复测发现：SIGHUP handler 自己的 log() 就足以触发）。
  // 装 noop error 监听吞掉，保证压缩→导入全程不被日志写崩。
  process.stdout?.on?.('error', () => {});
  process.stderr?.on?.('error', () => {});
  process.on('exit', () => { try { killProxyGroup('SIGKILL'); } catch { /* */ } });

  log(`session: ${sid}`);
  // 逐族主流量上游 + 来源标注（排障时直接看出「为什么转发到这」——每条链
  // 的解析依据见 agent-upstream.ts 头注）
  const display = primaryUpstream(profile, upstreams);
  log(`profile: ${profile}  upstream: ${display.upstream}  (source: ${display.source})`);
  if (profile === 'dsh') {
    log('  dsh baseURL → proxy via $DEEPSEEK_BASE_URL');
    log('  note: profile 的 cordis.patch.yml 若显式写了 llm-deepseek baseURL，会盖过该覆盖');
  }
  if (profile === 'opencode' || profile === 'cannbot') {
    const ids = opencodeProviderIds;
    const src = parseOpencodeProvider(agentArgs) ? '-m'
      : 'auth.json + opencode.json[c]';
    log(`  opencode providers: ${ids.join(', ')}  (from ${src}; baseURL → proxy via /<providerId>/ prefix)`);
    for (const id of ids) {
      const up = upstreams.providerUpstreams[id];
      if (up) log(`    ${id} → ${up}`);
      else log(`    ${id} → (upstream not found in binary/models.dev cache/config; will use default ${upstreams.openai.upstream} — set CONTEXT_PROXY_OPENAI_UPSTREAM if wrong)`);
    }
    log(`  2.x isolation: ${args.includes('--standalone')
      ? '--standalone 已注入（私有服务，OPENCODE_CONFIG_CONTENT 对发调进程生效）'
      : '未注入（未检测到该 flag / 子命令不支持——若为 2.x 共享服务形态，捕获可能为空）'}`);
  }
  if (profile === 'codex' && codexDiscovery) {
    // 作用域与分层可见性（排障 #156 类问题的第一线索）：
    //   config 根 / 隧道表 / argv 层改道条目 / 活跃 provider 声明
    const configIds = codexDiscovery.table ? Object.keys(codexDiscovery.table.providers) : [];
    log(`  codex config: ${codexDiscovery.table ? `${configIds.length} provider tunnel(s)` : 'no custom [model_providers]'}  (CODEX_HOME-aware)`);
    if (codexDiscovery.argvTunnelIds.length > 0) {
      log(`  codex argv -c providers (rewritten to tunnel): ${codexDiscovery.argvTunnelIds.join(', ')}`);
    }
    if (codexDiscovery.modelProvider) {
      log(`  codex active provider (argv): ${codexDiscovery.modelProvider}  (选择原样保留，cpx 不改动)`);
    }
  }
  log(`proxy: http://127.0.0.1:${sessionProxy.port}  (per-session, sid pinned via env)`);
  // claude 会话的捕获文件按 claude 自己的 session id（请求头）命名 —— 与
  // claude 原生 jsonl 1:1 对应；cpx 钉定的占位文件仅在无 header 的协议
  // （opencode/generic）下承载记录。live watch 跟踪整个目录。
  log(`capture: ${PROXY_DIR}/cpx-<claude-session-id>.jsonl  (本次占位: cpx-${sid.slice(0, 8)}…)`);
  log(`  watch live: tail -F "${PROXY_DIR}"/*.jsonl`);
  const maskSecrets = (args: string[]) => args.map(a => redactString(a));
  log(`launching: ${agentCmd} ${maskSecrets(args).join(' ')}`);

  const noProxy = loopbackNoProxy();
  const child = spawn(agentCmd, args, {
    stdio: 'inherit',
    // CPX_SESSION_ID：会话定位工牌——agent 及其 bash 工具子进程自动继承，
    // 收尾时裸跑 `cpx upload` 即可精确命中本会话（并发机器不传错别人的）
    // NO_PROXY：agent→proxy 恒走回环直连。全局/窗口级梯子（shell 导出的
    // HTTP(S)_PROXY）会被 reqwest/node/curl 类客户端照单全收，不排除
    // localhost 就把本地跳也丢给梯子。合并而非覆盖用户已有的 NO_PROXY。
    env: { ...process.env, NO_PROXY: noProxy, no_proxy: noProxy, ...env, CPX_SESSION_ID: sid },
  });
  agentChild = child;
  if (terminateWhenSpawned) terminateAgent();

  let agentExitCode = 1;
  await new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      agentExited = true;
      const signalNumber = signal ? os.constants.signals[signal] : undefined;
      agentExitCode = code ?? (signalNumber ? 128 + signalNumber : 1);
      resolve();
    });
    child.once('error', (e) => { log(`agent error: ${e.message}`); agentExited = true; agentExitCode = 1; resolve(); });
  });

  await finalizeSession(agentExitCode, { sid, jsonlPath, stopProxy, skipImport: () => skipImport, profile });
}

// ── 会话收尾（agent 退出后的唯一出口；被信号中断时同样走这里）──────────
// 停代理（等它把进行中的记录写盘）→ 读运行清单 → 清占位与清单 → 7z 压缩
// + meta 打 governed 标记 → insight 在运行则导入。退出码恒为 agent 的退出
// 结果（普通退出码原样透传，信号终止映射 128 + signo），捕获压缩 / 导入
// 成败不覆盖它。
async function finalizeSession(
  agentExitCode: number,
  ctx: { sid: string; jsonlPath: string; stopProxy: () => Promise<void>; skipImport: () => boolean; profile: AgentProfile },
): Promise<never> {
  const { sid, jsonlPath, stopProxy, profile } = ctx;
  await stopProxy();

  // The proxy routes each record by claude's REAL session id (request header),
  // which differs from cpx's pinned sid — and /resume can switch ids mid-run,
  // producing several capture files. The <pinned>.sids manifest (appended on
  // first emit per sid) is the authoritative list of files this run produced.
  const sidsFile = sidsFilePath(sid);
  // {sid, file}: sid is the REAL session id (manifest value, unprefixed) — it
  // becomes the insight taskId/URL; file is the cpx- prefixed capture path.
  const produced: Array<{ sid: string; file: string }> = [];
  try {
    const seen = new Set<string>();
    for (const s of fs.readFileSync(sidsFile, 'utf-8').split('\n').map(x => x.trim()).filter(Boolean)) {
      if (seen.has(s)) continue;
      seen.add(s);
      // 单条坏值只跳过它自己（writer 的路径 helper 对不合法标识会抛错；放在
      // 循环外层 catch 里会让一条坏行把整个清单吞掉 → 本次运行全部捕获被
      // 当成「没产出」）
      if (!isSafeSid(s)) { log(`忽略运行清单里的非法会话标识: ${JSON.stringify(s).slice(0, 80)}`); continue; }
      const p = sessionFilePath(s);
      const rp = resolveCapturePath(p);
      if (fs.existsSync(rp) && fs.statSync(rp).size > 0) produced.push({ sid: s, file: p });
    }
  } catch { /* no manifest (no records emitted) */ }
  // Legacy/no-header protocols (opencode/generic) emit to the pinned file only.
  const jsonlResolved = resolveCapturePath(jsonlPath);
  if (produced.length === 0 && fs.existsSync(jsonlResolved) && fs.statSync(jsonlResolved).size > 0) {
    produced.push({ sid, file: jsonlPath });
  }

  // The pinned placeholder file is eagerly created at proxy startup so the
  // printed path / tail work before the first request; drop it when this run
  // routed everything elsewhere (both plaintext and compressed forms).
  // The manifest is per-run scratch — always drop.
  try {
    if (!produced.some(x => x.file === jsonlPath)) {
      for (const f of [jsonlPath, `${jsonlPath}.7z`, `${jsonlPath}.gz`]) {
        if (fs.existsSync(f)) fs.rmSync(f);
      }
    }
  } catch { /* best-effort */ }
  try { if (fs.existsSync(sidsFile)) fs.unlinkSync(sidsFile); } catch { /* best-effort */ }

  if (produced.length === 0) {
    log('no capture file produced — nothing to import');
    process.exit(agentExitCode);
  }

  // 7z at rest（docs/COMPRESSION-DESIGN.md）：会话关闭，所有本运行产物 + 其
  // subagents 压缩为 .jsonl.7z —— 在 normalize/import 之前，sourcePath 一次
  // 定型为 .7z。同时给伴生 cc-session-meta 打 governed 标记（spec §4.4）：
  // 字节流已经 cpx 落盘入口 redactor 全量清洗（server.ts dispatchEmit），
  // lake 上传侧据此走直传快路径（免解压重洗重压）。
  const markGoverned = (sidRaw: string): void => updateSessionMeta(sidRaw, { governed: true });
  for (const { file: p } of produced) {
    const sid0 = path.basename(p, '.jsonl').replace(/^cpx-/, '');
    const subDir = path.join(PROXY_DIR, sid0, 'subagents');
    try {
      compressCaptureFile(p);
      if (fs.existsSync(subDir)) {
        for (const f of fs.readdirSync(subDir)) {
          if (f.endsWith('.jsonl')) compressCaptureFile(path.join(subDir, f));
        }
      }
      markGoverned(sid0);
    } catch (e) { log(`compress failed (${p}): ${e instanceof Error ? e.message : String(e)}`); }
  }

  // Opportunistic import only: insight running → import + browser; otherwise
  // keep captures at rest and point at insight's own import UI (never start
  // insight here). 收尾期间又被信号打断（skipImport）同样只留在盘上。
  const importLive = !ctx.skipImport() && await insightUp();
  if (!importLive) {
    log(`insight not running — ${produced.length} capture(s) kept at ${PROXY_DIR}; import later via insight Web UI「Import Session → JSONL」（cpx-<sid>.jsonl.7z 可直接选，cpx- 前缀与 .7z/.gz 自动处理）or \`cpx list\` to browse`);
  }
  let lastUrl: string | null = null;
  for (const { sid: captureSid, file: p } of produced) {
    const pGz = resolveCapturePath(p);
    log(`captured ${(fs.statSync(pGz).size / 1024).toFixed(1)}KB [${captureSid}]`);
    log(`  capture  : ${pGz}`);
    const agentLog = profile === 'claude' ? claudeNativeLogPath(captureSid)
      : profile === 'opencode' || profile === 'cannbot' ? opencodeNativePaths()
      : null;
    if (agentLog) log(`  agent log: ${agentLog}`);
    // 直接导入 verbatim 捕获：adapter 双形态透明解压，taskId 用清单里的
    // 真实 sid（无 cpx- 前缀），subagents 按 <sid>/subagents/ 布局发现，
    // sourcePath 一次定型为压缩态 verbatim。
    const importPath = pGz;
    if (!importLive) continue;
    log(`  importing: ${importPath}`);
    const result = await triggerIngest(captureSid, importPath);
    // 导入成功的标记写进会话 meta：`cpx prune --imported-only` 据此只删已经进了 insight 的会话
    if (result?.imported) updateSessionMeta(captureSid, { imported: true, importedAt: new Date().toISOString() });
    // Insight 0.2.x 详情页路由是 /run/solo:<taskId>(旧 /session/<taskId> 已 404);
    // cpx 与 context-insight 的路由契约,随 insight 版本演进同步维护。
    if (result) lastUrl = `${INSIGHT_BASE}/run/solo:${captureSid}`;
    else log('  ingest failed; you can import manually via the context-insight UI');
  }
  if (lastUrl) {
    log(`✅ imported → opening ${lastUrl}`);
    openBrowser(lastUrl);
  }
  enforceCaptureLimit();
  // cpx's status reports the wrapped agent outcome, independently of capture
  // and import success. Callers using `set -e` must handle agent failures.
  process.exit(agentExitCode);
}

main().catch((e) => { log(e instanceof Error ? e.message : String(e)); process.exit(1); });
