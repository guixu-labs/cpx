// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 抓取文件的清理规则。
//
// 抓取文件会一直留在盘上，只能手动删。这里定下「哪些可以删、按什么顺序删」：
//
//   可以删的会话（三个条件都要满足）：
//     1. 已经压缩归档（.jsonl.7z / .jsonl.gz），不是还在写的明文
//     2. 没有运行中的代理在写它
//     3. 满足下面任意一条删除理由
//   删除理由：
//     - 超过指定的天数没改过（--days N）
//     - 抓取目录的总占用超过了上限（--max-size 5GB），这时从最旧的开始删，删到不超为止
//   额外的保护：--imported-only 只删已经成功导入 insight 的会话。
//
// 手动清理（`cpx prune`）先把要删的会话列出来，确认后才删；--dry-run 只列不删。
// 自动清理（会话结束时，`cpx config max-size` 设过上限才会发生）只动超过
// keep-days（默认 7 天）的会话，最近几天的会话永远不会被自动删掉。

import fs from 'node:fs';
import path from 'node:path';
import { captureStem } from '../writer.ts';
import { fmtSize, type CaptureEntry } from './capture-status.ts';

/** 一个会话在盘上的全部文件：主文件、会话 meta、子代理目录。 */
export interface PrunableEntry {
  entry: CaptureEntry;
  bytes: number;
  /** 会话 meta 里的 cwd（抓取时 agent 的工作目录） */
  cwd: string | null;
  /** 会话 meta 里的 imported 标记：cpx 收尾时成功导入 insight 后写入 */
  imported: boolean;
}

export interface RetentionPolicy {
  /** 超过这么多天没改过的可以删；不设时不按天数删 */
  olderThanDays: number | null;
  /** 抓取目录总占用超过这个上限时，从最旧的开始删到不超为止；不设时不按容量删 */
  maxBytes: number | null;
  /** 只删已经导入 insight 的会话 */
  importedOnly: boolean;
  /** 自动清理专用：olderThanDays 是硬下限，--max-size 补选也只从超过天数的会话里挑；手动 prune 不设，保持并集语义 */
  olderThanDaysAsFloor?: boolean;
}

export const DEFAULT_KEEP_DAYS = 7;

const SIZE_UNIT: Record<string, number> = {
  b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4,
};

/** 把「5GB」「300MB」「1.5gb」这样的写法换算成字节数。写法不对时返回 null。 */
export function parseSize(text: string): number | null {
  const m = text.trim().match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'b').toLowerCase();
  return Number.isFinite(n) && n >= 0 ? Math.round(n * SIZE_UNIT[unit]) : null;
}

/** 命令行里 `--max-size` / `--days` 的值：`--max-size 5GB` 和 `--max-size=5GB` 两种写法都认。 */
export function flagValue(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1] ?? null;
  const prefix = `${name}=`;
  const eq = argv.find(a => a.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : null;
}

export interface PruneArgs extends RetentionPolicy {
  dryRun: boolean;
  /** 跳过确认直接删 */
  yes: boolean;
}

/** 解析 `cpx prune` 的参数。参数不对时返回一段说明文字。 */
export function parsePruneArgs(argv: string[]): PruneArgs | { error: string } {
  const out: PruneArgs = { olderThanDays: null, maxBytes: null, importedOnly: false, dryRun: argv.includes('--dry-run'), yes: argv.includes('--yes') || argv.includes('-y') };
  const days = flagValue(argv, '--days');
  if (days != null) {
    const n = Number(days);
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return { error: `--days 要是非负整数（天），收到：${days}` };
    out.olderThanDays = n;
  }
  const size = flagValue(argv, '--max-size');
  if (size != null) {
    const b = parseSize(size);
    if (b == null) return { error: `--max-size 的写法像这样：5GB、500MB、1.5GB，收到：${size}` };
    out.maxBytes = b;
  }
  out.importedOnly = argv.includes('--imported-only');
  if (out.olderThanDays == null && out.maxBytes == null) {
    return { error: '至少给出一个删除理由：--days <天>（超过这么多天没改过的）或 --max-size <大小>（总占用超过这个上限时从最旧的删起）' };
  }
  return out;
}

function dirBytes(d: string): number {
  let total = 0;
  let stack = [d];
  while (stack.length) {
    const cur = stack.pop()!;
    let names: fs.Dirent[] = [];
    try { names = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const n of names) {
      const full = path.join(cur, n.name);
      if (n.isDirectory()) stack.push(full);
      else { try { total += fs.statSync(full).size; } catch { /* raced */ } }
    }
  }
  return total;
}

/** 给每个会话算出它在盘上的全部占用，并读出 meta 里的工作目录和导入标记。 */
export function withDiskUsage(entries: CaptureEntry[], proxyDir: string): PrunableEntry[] {
  return entries.map(entry => {
    const sid = entry.sid;
    const stem = captureStem(sid);
    let bytes = entry.size;
    try { bytes += fs.statSync(path.join(proxyDir, `${stem}.meta.json`)).size; } catch { /* 没有 meta */ }
    bytes += dirBytes(path.join(proxyDir, sid));
    return { entry, bytes, cwd: entry.cwd, imported: entry.imported };
  });
}

/**
 * 按规则选出要删的会话，按删除顺序排列（最旧的在前）。
 *
 * totalBytes 是抓取目录的总占用（用来判断是否超过上限），liveSids 是运行中的代理
 * 正在写的会话 id。
 */
export function selectPrunable(all: PrunableEntry[], policy: RetentionPolicy, now: number, totalBytes: number, liveSids: Set<string>): PrunableEntry[] {
  const candidates = all.filter(p =>
    !p.entry.live && !liveSids.has(p.entry.sid) && (!policy.importedOnly || p.imported));
  const byAge = policy.olderThanDays == null
    ? new Set<string>()
    : new Set(candidates.filter(p => now - p.entry.mt > policy.olderThanDays! * 86_400_000).map(p => p.entry.sid));
  const picked = new Set<string>(byAge);
  if (policy.maxBytes != null && totalBytes > policy.maxBytes) {
    let remaining = totalBytes;
    // 已经由天数规则选中的先算作腾出的空间，再从最旧的开始补
    for (const p of all) if (picked.has(p.entry.sid)) remaining -= p.bytes;
    // 自动清理时 olderThanDays 是硬下限，补选也只能从超过天数的会话里挑；手动 prune 从全部可删会话里补
    const pool = policy.olderThanDaysAsFloor && policy.olderThanDays != null
      ? candidates.filter(p => byAge.has(p.entry.sid))
      : candidates;
    for (const p of [...pool].sort((a, b) => a.entry.mt - b.entry.mt)) {
      if (remaining <= policy.maxBytes) break;
      if (picked.has(p.entry.sid)) continue;
      picked.add(p.entry.sid);
      remaining -= p.bytes;
    }
  }
  return all.filter(p => picked.has(p.entry.sid)).sort((a, b) => a.entry.mt - b.entry.mt);
}

/** 删除一个会话在盘上的全部文件。 */
export function removeEntry(p: PrunableEntry, proxyDir: string): void {
  const sid = p.entry.sid;
  const stem = captureStem(sid);
  for (const name of [`${stem}.jsonl`, `${stem}.jsonl.7z`, `${stem}.jsonl.gz`, `${stem}.meta.json`, `${stem}.sids`, `${stem}.state.json`]) {
    try { fs.rmSync(path.join(proxyDir, name), { force: true }); } catch { /* 已经不在了 */ }
  }
  try { fs.rmSync(path.join(proxyDir, sid), { recursive: true, force: true }); } catch { /* 没有子代理目录 */ }
}

/** 把选中的会话排成几行文字，清理前列给用户看。 */
export function formatPruneList(picked: PrunableEntry[], policy: RetentionPolicy): string {
  const lines: string[] = [];
  if (picked.length === 0) return '没有符合删除条件的会话。';
  const total = picked.reduce((s, p) => s + p.bytes, 0);
  const why = [
    policy.olderThanDays != null ? `超过 ${policy.olderThanDays} 天没改过` : null,
    policy.maxBytes != null ? `总占用超过 ${fmtSize(policy.maxBytes)}` : null,
  ].filter(Boolean).join('，或');
  lines.push(`将删除 ${picked.length} 个会话，腾出 ${fmtSize(total)}（${why}${policy.importedOnly ? '；只限已导入 insight 的' : ''}）：`);
  for (const p of picked) {
    const when = new Date(p.entry.mt).toISOString().slice(0, 16).replace('T', ' ');
    const proj = p.cwd ? `  ${p.cwd}` : '';
    lines.push(`  ${when}  ${fmtSize(p.bytes).padStart(9)}  ${p.entry.sid.slice(0, 36).padEnd(36)}${p.imported ? '  [已导入]' : '  [未导入 insight]'}${proj}`);
  }
  return lines.join('\n');
}
