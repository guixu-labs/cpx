// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 抓取文件的状态视图：`cpx status` 与 `cpx list` 共用。
//
// 这里回答三个问题：
//   1. 抓取目录里有哪些会话、各多大（scanCaptureEntries，按会话合并明文与压缩态）
//   2. 现在有哪些代理在跑、各自正在写哪些文件、写了多少（liveCaptures）
//   3. 这些信息怎么排成一段文字（renderStatus）
//
// 「正在写哪些文件」以代理的会话清单为准：代理启动时拿到的是 cpx 指定的
// 会话 id，而 claude 的真实会话 id 来自请求头，一次抓取可能写到好几个文件。
// 代理每为一个会话写过记录，就把这个会话 id 追加到 <占位会话>.sids 清单里，
// 所以清单加上占位会话本身，就是这个代理写过记录的全部文件。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEnvelopeWithLegacy } from '../envelope.ts';
import { captureStem, sidsFilePath, sessionFilePath } from '../writer.ts';
import { isOrphanedProc, type ProxyProc } from './proxy-procs.ts';
import { readRunState, type RunStateFile } from '../run-state.ts';

export interface CaptureEntry {
  sid: string;
  file: string;
  size: number;
  mt: number;
  framework: string | null;
  protocol: string | null;
  subagents: number;
  /** 明文态：代理还在往里写，或者收尾没走到压缩 */
  live: boolean;
  /** 抓取时 agent 的工作目录（来自会话 meta；旧文件没有这个字段时为 null） */
  cwd: string | null;
  /** cpx 收尾时成功导入 insight 后写入的标记；没导入过（或旧文件）为 false */
  imported: boolean;
}

/** 正在运行的一个代理，以及它写过记录的文件。 */
export interface LiveCapture {
  pid: number;
  port: number | null;
  /** 代理启动时 cpx 指定的会话 id */
  sid: string | null;
  ageSec: number | null;
  orphaned: boolean;
  files: LiveFile[];
  /** 已写字节数合计 */
  bytes: number;
  /** 代理的运行时状态（进行中的请求数等）；代理没写状态文件时为 null */
  state: RunStateFile | null;
}

export interface LiveFile {
  /** 文件名（不含目录） */
  file: string;
  /** 文件对应的会话 id（去掉 cpx- 前缀） */
  sid: string;
  size: number;
  /** 最后一次写入距现在的秒数 */
  writeAgoSec: number;
  /** 距上一次刷新新写入的字节数；第一次刷新时为 null */
  growth: number | null;
}

export function fmtSize(b: number): string {
  if (b < 1048576) return `${(b / 1024).toFixed(1)}KB`;
  if (b < 1073741824) return `${(b / 1048576).toFixed(1)}MB`;
  return `${(b / 1073741824).toFixed(2)}GB`;
}

export function fmtAge(s: number | null): string {
  if (s == null || !Number.isFinite(s)) return '-';
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
}

export function fmtLocalTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function readSessionMetaFor(stem: string, sid: string): { framework: string | null; protocol: string | null; cwd: string | null; imported: boolean } {
  // emitter 统一写 <stem>.meta.json（stem 含 cpx- 前缀）；裸 sid 手动拷贝的
  // 老文件兜底再试一次 cpx-<sid>.meta.json。
  const candidates = [
    path.join(proxyDir(), `${stem}.meta.json`),
    path.join(proxyDir(), `cpx-${sid}.meta.json`),
  ];
  for (const c of candidates) {
    try {
      const xb = readEnvelopeWithLegacy(JSON.parse(fs.readFileSync(c, 'utf-8')));
      if (xb?.schema === 'cc-session-meta') {
        return {
          framework: typeof xb.data.framework === 'string' ? xb.data.framework : null,
          protocol: typeof xb.data.protocol === 'string' ? xb.data.protocol : null,
          cwd: typeof xb.data.cwd === 'string' && xb.data.cwd !== '' ? xb.data.cwd : null,
          imported: xb.data.imported === true,
        };
      }
    } catch { /* next candidate */ }
  }
  return { framework: null, protocol: null, cwd: null, imported: false };
}

function proxyDir(): string {
  // 与 writer.dir() 同源：每次读 env，测试里改了环境变量立即生效
  // 与 writer.ts 里 PROXY_DIR 的默认值一致
  return process.env.CONTEXT_PROXY_DIR ?? path.join(os.homedir(), '.context-insight', 'proxy');
}

function countSubagents(sid: string): number {
  // subagents 目录按 sid（无 cpx- 前缀）挂载；.jsonl/.jsonl.7z/.jsonl.gz 同 stem 去重。
  const stems = new Set<string>();
  try {
    for (const n of fs.readdirSync(path.join(proxyDir(), sid, 'subagents'))) {
      const m = n.match(/^(.+)\.jsonl(\.7z|\.gz)?$/);
      if (m) stems.add(m[1]);
    }
  } catch { /* no subagents */ }
  return stems.size;
}

/** 列出抓取目录里的会话，按最后修改时间降序。同一步明文与压缩态合并成一条
 *  （明文 > .7z > .gz，与 writer.resolveCapturePath 的优先级一致）。 */
export function scanCaptureEntries(): CaptureEntry[] {
  const dir = proxyDir();
  const byStem = new Map<string, { file: string; size: number; mt: number; live: boolean }>();
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  for (const name of names) {
    const m = name.match(/^(.+)\.jsonl(\.7z|\.gz)?$/);
    if (!m) continue;
    const stem = m[1];
    if (byStem.has(stem)) continue;
    const plain = path.join(dir, `${stem}.jsonl`);
    const z7 = path.join(dir, `${stem}.jsonl.7z`);
    const gz = path.join(dir, `${stem}.jsonl.gz`);
    const file = fs.existsSync(plain) ? plain : fs.existsSync(z7) ? z7 : gz;
    try {
      const st = fs.statSync(file);
      if (st.size === 0) continue; // 占位空文件（无记录的候选）
      byStem.set(stem, { file, size: st.size, mt: st.mtimeMs, live: file === plain });
    } catch { /* raced/deleted */ }
  }
  const out: CaptureEntry[] = [];
  for (const [stem, v] of byStem) {
    const sid = stem.replace(/^cpx-/, '');
    const meta = readSessionMetaFor(stem, sid);
    out.push({ sid, ...v, ...meta, subagents: countSubagents(sid) });
  }
  return out.sort((a, b) => b.mt - a.mt);
}

function readFileState(file: string): { size: number; mt: number } | null {
  try {
    const st = fs.statSync(file);
    return st.size === 0 ? null : { size: st.size, mt: st.mtimeMs };
  } catch { return null; }
}

/** 每个正在运行的代理写过记录的文件。prevSizes 是上一次刷新时各文件的大小，
 *  用来算这一段时间新写了多少。 */
export function liveCaptures(
  proxies: ProxyProc[], now = Date.now(), prevSizes: Map<string, number> = new Map(), alive: (pid: number) => boolean = defaultAlive,
): LiveCapture[] {
  const out: LiveCapture[] = [];
  for (const p of proxies) {
    const sids = new Set<string>();
    if (p.sid) sids.add(p.sid);
    if (p.sid) {
      try {
        for (const line of fs.readFileSync(sidsFilePath(p.sid), 'utf-8').split('\n')) {
          if (line.trim()) sids.add(line.trim());
        }
      } catch { /* 还没有任何记录：清单文件不存在 */ }
    }
    const files: LiveFile[] = [];
    for (const sid of sids) {
      const file = sessionFilePath(sid);
      const st = readFileState(file);
      if (!st) continue;
      const growth = prevSizes.has(file) ? Math.max(0, st.size - prevSizes.get(file)!) : null;
      // 文件的修改时间可能比 Date.now() 略晚（两个时钟的精度不同），刚写完的文件按 0 秒前算
      const writeAgoSec = Math.max(0, (now - st.mt) / 1000);
      files.push({ file: path.basename(file), sid, size: st.size, writeAgoSec, growth });
    }
    out.push({
      pid: p.pid,
      port: p.port,
      sid: p.sid,
      ageSec: p.ageSec,
      orphaned: isOrphanedProc(p, alive),
      state: p.sid ? readRunState(p.sid, alive) : null,
      files,
      bytes: files.reduce((s, f) => s + f.size, 0),
    });
  }
  return out;
}

function defaultAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 抓取目录占用的磁盘空间（含子代理目录与伴生文件）。 */
export function captureDirBytes(dir: string = proxyDir()): number {
  let total = 0;
  let stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let names: string[] = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const n of names) {
      const full = path.join(d, n.name);
      if (n.isDirectory()) stack.push(full);
      else { try { total += fs.statSync(full).size; } catch { /* raced */ } }
    }
  }
  return total;
}

/** Sum dedup marker lines in a capture: {deduped:true, originalChars} lines
 *  record how much repeated injection content was replaced by a marker. */
export function dedupStats(file: string, readCaptureText: (f: string) => string): { savedChars: number; dedupedCount: number } {
  let savedChars = 0;
  let dedupedCount = 0;
  try {
    const raw = readCaptureText(file).split('\n');
    for (const line of raw) {
      if (!line.includes('"deduped":true')) continue;
      try {
        const j = JSON.parse(line);
        if (j.deduped === true && typeof j.originalChars === 'number') {
          savedChars += j.originalChars;
          dedupedCount++;
        }
      } catch { /* skip malformed */ }
    }
  } catch { /* unreadable */ }
  return { savedChars, dedupedCount };
}

export interface StatusView {
  insightUp: boolean;
  insightBase: string;
  dir: string;
  dedupInjection: boolean;
  live: LiveCapture[];
  entries: CaptureEntry[];
  dirBytes: number;
  /** 刷新序号；持续刷新模式下每过一次加一，单次输出时为 null */
  tick: number | null;
  now: Date;
}

const RECENT_LIMIT = 8;

/** `cpx status` 输出的文字。持续刷新模式（tick 非 null）不显示去重统计：
 *  那需要把每个抓取文件整份解压读一遍，两秒一次的刷新里做不起。 */
export function renderStatus(view: StatusView, dedupOf: (file: string) => { savedChars: number; dedupedCount: number } | null): string {
  const lines: string[] = [];
  const { live, entries } = view;
  lines.push(`context-insight : ${view.insightUp ? `up   ${view.insightBase}` : 'down (capture runs without it; import via insight Web UI)'}`);
  lines.push(`captures dir    : ${view.dir}`);
  lines.push(`disk usage      : ${fmtSize(view.dirBytes)}  (${entries.length} 个会话)`);
  lines.push(`dedup injection : ${view.dedupInjection ? 'on' : 'off'}  (cpx config dedup on|off)`);

  lines.push('');
  lines.push(live.length === 0
    ? '正在抓取       : 没有  (代理只在 cpx 运行期间存在)'
    : `正在抓取       : ${live.length} 个代理在运行`);
  for (const c of live) {
    const stale = c.orphaned ? '  [stale: 父进程已退出]' : '';
    lines.push(`  pid ${c.pid}  port ${c.port ?? '-'}  已运行 ${fmtAge(c.ageSec)}  合计 ${fmtSize(c.bytes)}${stale}`);
    lines.push(`    会话 ${c.sid ?? '-'}`);
    if (c.state) {
      // lastStatus 与 lastResponseAt 一起判空：readRunState 不保证两者成对，
      // 旧版本或手改的状态文件可能只有 lastStatus、lastResponseAt 为 null，
      // 此时相减会把 null 当 0 算出一个无意义的巨大时长。
      const last = c.state.lastStatus == null || c.state.lastResponseAt == null
        ? ''
        : `  最近一次 ${c.state.lastStatus}${c.state.lastStatus >= 400 ? '（失败）' : ''}  ${fmtAge((view.now.getTime() - c.state.lastResponseAt) / 1000)}前`;
      lines.push(`    进行中的请求 ${c.state.inflight} 个  已完成 ${c.state.requests} 个${last}`);
    }
    if (c.files.length === 0) {
      lines.push('    还没有写入记录（每个请求的响应结束后才写入）');
      continue;
    }
    for (const f of c.files) {
      const growth = f.growth == null ? '' : `  +${fmtSize(f.growth)}`;
      lines.push(`    ${f.file}  ${fmtSize(f.size).padStart(9)}  最后写入 ${fmtAge(f.writeAgoSec).padStart(6)} 前${growth}`);
    }
  }

  lines.push('');
  if (entries.length === 0) {
    lines.push('抓取文件       : 还没有');
  } else {
    lines.push(`最近的抓取     : 显示 ${Math.min(RECENT_LIMIT, entries.length)} 个，共 ${entries.length} 个（cpx list 查看全部）`);
    let savedTotal = 0;
    let dedupTotal = 0;
    for (const e of entries.slice(0, RECENT_LIMIT)) {
      let comp = '';
      const d = view.tick == null ? dedupOf(e.file) : null;
      if (d) {
        savedTotal += d.savedChars;
        dedupTotal += d.dedupedCount;
        const ratio = d.savedChars / (e.size + d.savedChars);
        if (d.dedupedCount > 0) comp = `  dedup ×${d.dedupedCount}  压缩率 ${(ratio * 100).toFixed(1)}%`;
      }
      const ago = (view.now.getTime() - e.mt) / 1000;
      lines.push(`  ${fmtLocalTime(e.mt)}  ${fmtSize(e.size).padStart(9)}  ${e.sid.slice(0, 44).padEnd(44)}${e.live ? ' live' : '     '}${comp}`);
    }
    if (dedupTotal > 0) {
      const shown = entries.slice(0, RECENT_LIMIT);
      const allSize = shown.reduce((s, c) => s + c.size, 0);
      lines.push(`  注入去重合计    : ${dedupTotal} 份重复注入已压缩，节省约 ${fmtSize(savedTotal)}（压缩率 ${(savedTotal / (allSize + savedTotal) * 100).toFixed(1)}%）`);
    }
  }
  if (view.tick != null) {
    lines.push('');
    lines.push(`刷新 #${view.tick}  ${view.now.toLocaleTimeString('zh-CN', { hour12: false })}  Ctrl+C 退出`);
  }
  return lines.join('\n');
}
