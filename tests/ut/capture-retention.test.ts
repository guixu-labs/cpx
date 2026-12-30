// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// You may refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import { describe, it, expect } from 'vitest';
import { flagValue, formatPruneList, parsePruneArgs, parseSize, selectPrunable, type PrunableEntry } from '../../src/cli/capture-retention.ts';

const DAY = 86_400_000;
const NOW = 1_000 * DAY;

function entry(sid: string, ageDays: number, bytes: number, opts: { live?: boolean; imported?: boolean } = {}): PrunableEntry {
  return {
    entry: { sid, file: `cpx-${sid}.jsonl.7z`, size: bytes, mt: NOW - ageDays * DAY, framework: null, protocol: null, subagents: 0, live: opts.live ?? false, cwd: `/work/${sid}`, imported: opts.imported ?? false },
    bytes, cwd: `/work/${sid}`, imported: opts.imported ?? false,
  };
}

describe('参数解析', () => {
  it('大小写法：5GB / 300mb / 1.5GB / 1024，不对的写法返回 null', () => {
    expect(parseSize('5GB')).toBe(5 * 1024 ** 3);
    expect(parseSize('300mb')).toBe(300 * 1024 ** 2);
    expect(parseSize('1.5GB')).toBe(Math.round(1.5 * 1024 ** 3));
    expect(parseSize('1024')).toBe(1024);
    expect(parseSize('abc')).toBeNull();
    expect(parseSize('-1GB')).toBeNull();
    expect(parseSize('5 XB')).toBeNull();
  });

  it('--flag 值、--flag=值 两种写法', () => {
    expect(flagValue(['--days', '30'], '--days')).toBe('30');
    expect(flagValue(['--days=30', '--dry-run'], '--days')).toBe('30');
    expect(flagValue(['--dry-run'], '--days')).toBeNull();
    expect(flagValue(['--days'], '--days')).toBeNull();
  });

  it('至少要有一个删除理由；--imported-only / --dry-run / --yes 可以叠加', () => {
    expect(parsePruneArgs([])).toMatchObject({ error: expect.stringContaining('至少给出一个删除理由') });
    expect(parsePruneArgs(['--days', 'x'])).toMatchObject({ error: expect.stringContaining('--days') });
    expect(parsePruneArgs(['--max-size', 'lots'])).toMatchObject({ error: expect.stringContaining('--max-size') });
    expect(parsePruneArgs(['--days', '30', '--max-size', '2GB', '--imported-only', '--dry-run', '-y'])).toEqual({
      olderThanDays: 30, maxBytes: 2 * 1024 ** 3, importedOnly: true, dryRun: true, yes: true,
    });
  });
});

describe('选删规则', () => {
  const all = [
    entry('old-a', 40, 100, { imported: true }),
    entry('old-b', 35, 100),
    entry('mid-c', 10, 100),
    entry('new-d', 1, 100),
    entry('live-e', 50, 100, { live: true }),
  ];

  it('按天数：只选超过天数、并且已经归档的；明文态（还在写）不选；最旧的排前面', () => {
    const picked = selectPrunable(all, { olderThanDays: 30, maxBytes: null, importedOnly: false }, NOW, 500, new Set());
    expect(picked.map(p => p.entry.sid)).toEqual(['old-a', 'old-b']);
  });

  it('运行中的代理正在写的会话不选，即使是压缩态', () => {
    const picked = selectPrunable(all, { olderThanDays: 30, maxBytes: null, importedOnly: false }, NOW, 500, new Set(['old-a']));
    expect(picked.map(p => p.entry.sid)).toEqual(['old-b']);
  });

  it('按容量：总占用超上限时从最旧的开始选，选到不超为止', () => {
    // 总 500，上限 300：需要腾出 200 → 最旧的 old-a、old-b（各 100）
    const picked = selectPrunable(all, { olderThanDays: null, maxBytes: 300, importedOnly: false }, NOW, 500, new Set());
    expect(picked.map(p => p.entry.sid)).toEqual(['old-a', 'old-b']);
    // 上限 400：腾出 100 就够
    expect(selectPrunable(all, { olderThanDays: null, maxBytes: 400, importedOnly: false }, NOW, 500, new Set()).map(p => p.entry.sid)).toEqual(['old-a']);
    // 没超上限：不选
    expect(selectPrunable(all, { olderThanDays: null, maxBytes: 500, importedOnly: false }, NOW, 500, new Set())).toEqual([]);
  });

  it('按容量时 live 会话不可删：只从可删的会话里凑', () => {
    const picked = selectPrunable(all, { olderThanDays: null, maxBytes: 150, importedOnly: false }, NOW, 500, new Set());
    // 可删的是 old-a old-b mid-c new-d（400），需要把总占用压到 150 → 只能全删，也只到 100
    expect(picked.map(p => p.entry.sid)).toEqual(['old-a', 'old-b', 'mid-c', 'new-d']);
  });

  it('两条规则一起用：天数选中的算作已腾出的空间，再按容量补', () => {
    const picked = selectPrunable(all, { olderThanDays: 30, maxBytes: 250, importedOnly: false }, NOW, 500, new Set());
    // 天数选中 old-a old-b（腾 200 → 剩 300），还超 250 → 再补最旧的 mid-c
    expect(picked.map(p => p.entry.sid)).toEqual(['old-a', 'old-b', 'mid-c']);
  });

  it('自动清理硬下限：olderThanDaysAsFloor 时 --max-size 补选不碰更近的会话', () => {
    const picked = selectPrunable(all, { olderThanDays: 30, maxBytes: 250, importedOnly: false, olderThanDaysAsFloor: true }, NOW, 500, new Set());
    // 下限只放行 old-a、old-b（>30 天）；mid-c、new-d 更近，容量仍不够也不删
    expect(picked.map(p => p.entry.sid)).toEqual(['old-a', 'old-b']);
  });

  it('--imported-only：只看导入过的会话', () => {
    expect(selectPrunable(all, { olderThanDays: 30, maxBytes: null, importedOnly: true }, NOW, 500, new Set()).map(p => p.entry.sid)).toEqual(['old-a']);
    expect(selectPrunable(all, { olderThanDays: null, maxBytes: 1, importedOnly: true }, NOW, 500, new Set()).map(p => p.entry.sid)).toEqual(['old-a']);
  });
});

describe('清理清单的文字', () => {
  it('列出每个会话的时间、大小、导入标记和工作目录', () => {
    const text = formatPruneList([entry('old-a', 40, 2048, { imported: true })], { olderThanDays: 30, maxBytes: null, importedOnly: false });
    expect(text).toContain('将删除 1 个会话');
    expect(text).toContain('超过 30 天没改过');
    expect(text).toContain('[已导入]');
    expect(text).toContain('/work/old-a');
    expect(formatPruneList([], { olderThanDays: 30, maxBytes: 1, importedOnly: true })).toContain('没有符合删除条件的会话');
  });
});
