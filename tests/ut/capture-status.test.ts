// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// You may refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureDirBytes, liveCaptures, renderStatus, scanCaptureEntries } from '../../src/cli/capture-status.ts';
import { sidsFilePath, sessionFilePath } from '../../src/writer.ts';
import { RunState, readRunState, runStatePath } from '../../src/run-state.ts';
import type { ProxyProc } from '../../src/cli/proxy-procs.ts';

// 这里的 /proc 探测只对 Linux 有意义；liveCaptures 的孤儿判定需要 alive 回调，
// 用 ppid=null（未知 → 保守非孤儿）绕开。
let dir: string;
const PIN = 'pinned-0000-0000-0000-0000000000000000';
const REAL = 'real-0000-0000-0000-0000-000000000000001';

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-status-'));
  process.env.CONTEXT_PROXY_DIR = dir;
});
afterAll(() => {
  delete process.env.CONTEXT_PROXY_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

const proxy: ProxyProc = { pid: 4242, ppid: null, sid: PIN, upstream: 'http://u', ageSec: 75, port: 8123 };

describe('正在抓取的会话：以代理的会话清单为准', () => {
  it('代理还没有写任何记录：列出代理，文件为空', () => {
    fs.writeFileSync(sessionFilePath(PIN), ''); // 0 字节占位
    const [c] = liveCaptures([proxy]);
    expect(c.pid).toBe(4242);
    expect(c.files).toEqual([]);
    expect(c.bytes).toBe(0);
  });

  it('占位会话与请求头带来的真实会话各是一个文件，大小与最后写入时间来自文件', () => {
    fs.writeFileSync(sessionFilePath(PIN), '{"type":"user"}\n');
    fs.writeFileSync(sessionFilePath(REAL), '{"type":"assistant"}\n{"type":"user"}\n');
    fs.appendFileSync(sidsFilePath(PIN), REAL + '\n');
    const now = Date.now();
    const [c] = liveCaptures([proxy], now);
    expect(c.files.map(f => f.sid).sort()).toEqual([PIN, REAL].sort());
    const real = c.files.find(f => f.sid === REAL)!;
    expect(real.size).toBe(fs.statSync(sessionFilePath(REAL)).size);
    expect(real.file).toBe(`cpx-${REAL}.jsonl`);
    expect(real.writeAgoSec).toBeGreaterThanOrEqual(0);
    expect(real.writeAgoSec).toBeLessThan(5);
    expect(real.growth).toBeNull();
    expect(c.bytes).toBe(fs.statSync(sessionFilePath(PIN)).size + fs.statSync(sessionFilePath(REAL)).size);

    // 文件的修改时间比 now 还晚（时钟精度不同时会出现）：按 0 秒前算，不出负数
    const later = new Date(now + 5000);
    fs.utimesSync(sessionFilePath(REAL), later, later);
    const [c2] = liveCaptures([proxy], now);
    expect(c2.files.find(f => f.sid === REAL)!.writeAgoSec).toBe(0);
  });

  it('与上一次刷新相比新写入的字节数；没有变化时为 0', () => {
    const first = liveCaptures([proxy]);
    const prev = new Map(first[0].files.map(f => [sessionFilePath(f.sid), f.size] as const));
    fs.appendFileSync(sessionFilePath(REAL), '{"type":"assistant"}\n'.repeat(20));
    const [c] = liveCaptures([proxy], Date.now(), prev);
    const real = c.files.find(f => f.sid === REAL)!;
    expect(real.growth).toBe('{"type":"assistant"}\n'.length * 20);
    expect(c.files.find(f => f.sid === PIN)!.growth).toBe(0);
  });
});

describe('cpx status 的输出', () => {
  it('正在抓取：每个代理一行汇总，下面列出文件、大小、最后写入时间；没有代理时说明原因', () => {
    const text = renderStatus({
      insightUp: true, insightBase: 'http://127.0.0.1:1', dir, dedupInjection: false,
      live: liveCaptures([proxy]), entries: scanCaptureEntries(), dirBytes: captureDirBytes(dir), tick: null, now: new Date(),
    }, () => null);
    expect(text).toContain('正在抓取       : 1 个代理在运行');
    expect(text).toMatch(/pid 4242  port 8123  已运行 1m15s  合计 [\d.]+KB/);
    expect(text).toContain(`cpx-${REAL}.jsonl`);
    expect(text).toContain('最后写入');
    expect(text).toMatch(/disk usage\s+: [\d.]+KB\s+\(2 个会话\)/);
    expect(text).not.toContain('刷新 #');

    const idle = renderStatus({
      insightUp: false, insightBase: 'x', dir, dedupInjection: false,
      live: [], entries: scanCaptureEntries(), dirBytes: 0, tick: null, now: new Date(),
    }, () => null);
    expect(idle).toContain('正在抓取       : 没有');
    expect(idle).toContain('context-insight : down');
  });

  it('状态文件只有 lastStatus、lastResponseAt 为 null：不显示无意义时长', () => {
    // 旧版本/手改的状态文件可能 lastStatus 与 lastResponseAt 不一致，相减会把 null 当 0。
    fs.writeFileSync(runStatePath('state-partial'), JSON.stringify({
      schema: 'cpx-run-state', pid: 4242, port: 1, sid: 'state-partial',
      startedAt: 0, inflight: 0, requests: 1, lastRequestAt: 1,
      lastResponseAt: null, lastStatus: 500,
    }));
    const [c] = liveCaptures([{ ...proxy, sid: 'state-partial' }], Date.now(), new Map(), () => true);
    expect(c.state?.lastStatus).toBe(500);
    expect(c.state?.lastResponseAt).toBeNull();
    const text = renderStatus({
      insightUp: true, insightBase: 'x', dir, dedupInjection: false,
      live: [c], entries: [], dirBytes: 0, tick: null, now: new Date(),
    }, () => null);
    expect(text).toContain('进行中的请求 0 个  已完成 1 个');
    expect(text).not.toContain('最近一次');
  });

  it('持续刷新模式：带刷新序号，不调用去重统计', () => {
    let dedupCalls = 0;
    const text = renderStatus({
      insightUp: true, insightBase: 'x', dir, dedupInjection: false,
      live: [], entries: scanCaptureEntries(), dirBytes: 0, tick: 3, now: new Date(0),
    }, () => { dedupCalls++; return null; });
    expect(text).toContain('刷新 #3');
    expect(dedupCalls).toBe(0);
  });

  it('单次输出：去重统计只针对列出的最近 8 个文件，并显示总数', () => {
    for (let i = 0; i < 10; i++) fs.writeFileSync(sessionFilePath(`many-${String(i).padStart(4, '0')}`), '{"type":"user"}\n');
    let dedupCalls = 0;
    const text = renderStatus({
      insightUp: true, insightBase: 'x', dir, dedupInjection: true,
      live: [], entries: scanCaptureEntries(), dirBytes: captureDirBytes(dir), tick: null, now: new Date(),
    }, () => { dedupCalls++; return { savedChars: 100, dedupedCount: 0 }; });
    expect(dedupCalls).toBe(8);
    expect(text).toContain('显示 8 个，共 12 个');
    expect(text).toContain('dedup injection : on');
  });

});

describe('运行时状态文件', () => {
  it('读得到：内容正确且进程存活', () => {
    fs.writeFileSync(runStatePath('state-ok'), JSON.stringify({ schema: 'cpx-run-state', pid: 4242, port: 1, sid: 'state-ok', startedAt: 0, inflight: 2, requests: 5, lastRequestAt: 1, lastResponseAt: 2, lastStatus: 200 }));
    expect(readRunState('state-ok', () => true)).toMatchObject({ inflight: 2, requests: 5, lastStatus: 200 });
  });

  it('进程不存活、文件不存在或内容不对时当作没有', () => {
    expect(readRunState('state-ok', () => false)).toBeNull();
    expect(readRunState('state-missing', () => true)).toBeNull();
    fs.writeFileSync(runStatePath('state-bad'), '{"schema":"something-else"}');
    expect(readRunState('state-bad', () => true)).toBeNull();
    fs.writeFileSync(runStatePath('state-bad'), 'not json');
    expect(readRunState('state-bad', () => true)).toBeNull();
  });

  it('RunState 逐次更新计数并在退出时删除文件', () => {
    const rs = new RunState(runStatePath('state-live'), { pid: process.pid, port: 7, sid: 'state-live' });
    rs.requestStarted(1000);
    rs.requestStarted(2000);
    expect(readRunState('state-live', () => true)).toMatchObject({ inflight: 2, requests: 2, lastRequestAt: 2000, lastResponseAt: null });
    rs.responseFinished(200, 2500);
    rs.responseFinished(500, 2600);
    expect(readRunState('state-live', () => true)).toMatchObject({ inflight: 0, requests: 2, lastStatus: 500, lastResponseAt: 2600 });
    rs.remove();
    expect(fs.existsSync(runStatePath('state-live'))).toBe(false);
    expect(() => rs.remove()).not.toThrow();
  });
});
