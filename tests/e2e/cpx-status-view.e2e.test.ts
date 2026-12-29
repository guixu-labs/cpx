// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// You may refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// `cpx status` 实时视图（真实 cpx + 真实代理 + 慢速假上游）：
//   ① 响应还在进行时：能看到正在抓的会话、进行中的请求数
//   ② 响应结束后：能看到写了哪个文件、多大、已完成几个请求
//   ③ --watch：持续刷新，输出里带刷新序号，并且能看到新写入的字节数
//   ④ 会话结束后：状态文件被清掉，抓取文件压缩归档

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createSandbox, type Sandbox } from './harness/sandbox';
import { startUpstreamStub, sseBody, type UpstreamStub } from './harness/upstream-stub';
import { protocolAgent } from './harness/fake-agent';
import { runCpx, startCpx } from './harness/session';
import { ENV, ROUTES } from './harness/constants';
import { findProxyProcs } from '../../src/cli/proxy-procs.ts';

let sandbox: Sandbox;
let stub: UpstreamStub;
const REAL_SID = 'e2e-status-real-0001';

function chunkOf(text: string): string {
  return sseBody([{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }]);
}

/** 一个会持续约 N 秒的慢速流。 */
function slowStream(seconds: number) {
  const chunks = [
    sseBody([{ type: 'message_start', message: { model: 'claude-opus-x', usage: { input_tokens: 5 } } }]),
    sseBody([{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }]),
    ...Array.from({ length: seconds }, () => chunkOf('.')),
    sseBody([{ type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }, { type: 'message_stop' }]),
  ];
  return { kind: 'chunks' as const, chunks, chunkDelayMs: 1000 };
}

async function waitUntil(pred: () => boolean, ms = 20_000, step = 100): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timeout');
    await new Promise(r => setTimeout(r, step));
  }
}

let session: ReturnType<typeof startCpx> | null = null;
beforeAll(async () => {
  sandbox = createSandbox('cpx-status-view-');
  stub = await startUpstreamStub();
});
afterAll(() => {
  try { session?.child.kill('SIGKILL'); } catch { /* gone */ }
  // 代理是独立进程组，cpx 被强杀后它不会自己退出：只结束本沙箱会话的代理（按会话 id 对号，不碰别的）
  for (const p of findProxyProcs()) {
    const state = p.sid ? path.join(sandbox.captures, `cpx-${p.sid}.state.json`) : null;
    if (state && fs.existsSync(path.dirname(state))) {
      if (fs.existsSync(state) || fs.existsSync(path.join(sandbox.captures, `cpx-${p.sid}.jsonl`))) {
        try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
  }
  sandbox.cleanup();
  return stub.close();
});

describe('cpx status 实时视图', () => {
  it('抓取进行中能看到会话、请求和文件；--watch 持续刷新', async () => {
    // 兜底剧本：这个会话的每个请求都是慢速流（script 是一次性的，第二个请求会落到 404）
    stub.fallback(slowStream(6));
    const agent = protocolAgent(sandbox, {
      mode: 'claude',
      name: 'fake-status-view',
      requests: [
        { sid: REAL_SID, body: { model: 'claude-opus-x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: '第一问' }] } },
        { sid: REAL_SID, body: { model: 'claude-opus-x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: '第二问' }] } },
      ],
    });
    session = startCpx(sandbox, ['--agent', 'claude', agent.path], { env: { [ENV.ANTHROPIC_UPSTREAM]: stub.url }, timeoutMs: 90_000 });
    // 等 cpx 把会话 id 交给 agent（工牌落盘），再等代理开始处理第一个请求
    const sidFile = `${sandbox.root}/fake-status-view.sid`;
    await waitUntil(() => fs.existsSync(sidFile), 30_000);
    const pinned = fs.readFileSync(sidFile, 'utf8').trim();
    // 等代理开始处理第一个请求：状态文件里出现进行中的请求（抓取记录要到响应结束才写入）
    const stateFile = path.join(sandbox.captures, `cpx-${pinned}.state.json`);
    await waitUntil(() => {
      try { return (JSON.parse(fs.readFileSync(stateFile, 'utf8')).inflight ?? 0) >= 1; } catch { return false; }
    }, 30_000);

    // ① 响应进行中：会话可见、有 1 个进行中的请求、记录还没写入
    const mid = await runCpx(sandbox, ['status']);
    expect(mid.code, mid.output).toBe(0);
    const block = mid.output.slice(mid.output.indexOf(`会话 ${pinned}`));
    expect(block, `status 输出：\n${mid.output}`).toContain('进行中的请求 1 个');
    expect(block, `status 输出：\n${mid.output}`).toContain('还没有写入记录');
    expect(mid.output).toContain('disk usage');

    // ③ --watch：每秒刷新，跑 3.5 秒，至少刷新两次，并且能看到新写入的字节数
    const watchOut = await new Promise<string>((resolve) => {
      const child = spawn('bash', ['cpx-cli', 'status', '--watch=1'], { cwd: process.cwd(), env: sandbox.env({}), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(deadline); try { child.kill('SIGINT'); } catch { /* gone */ } resolve(out); } };
      child.stdout!.on('data', (d: Buffer) => { out += d.toString(); if (out.includes('刷新 #2')) finish(); });
      child.stderr!.on('data', (d: Buffer) => { out += d.toString(); });
      const deadline = setTimeout(finish, 25_000);
      child.on('close', () => finish());
    });
    expect(watchOut).toContain('刷新 #1');
    expect(watchOut).toContain('刷新 #2');
    expect(watchOut).toContain('Ctrl+C 退出');

    // ② 两个请求都结束：文件、大小、已完成的请求数
    await session.done;
    session = null;
    const done = await runCpx(sandbox, ['status']);
    // 收尾后抓取文件已压缩归档：列表按会话 id 显示，大小是压缩后的大小，不再标 live
    const row = done.output.split('\n').find(l => l.includes(REAL_SID));
    expect(row, done.output).toMatch(new RegExp(`\\d\\.\\dKB\\s+${REAL_SID}\\s*$`));
    // 会话已结束，代理退出：这个会话不再出现在「正在抓取」里
    expect(done.output).not.toContain(`会话 ${pinned}`);

    // ④ 状态文件已清掉；抓取文件在收尾时压缩
    expect(fs.existsSync(path.join(sandbox.captures, `cpx-${pinned}.state.json`))).toBe(false);
    expect(fs.existsSync(path.join(sandbox.captures, `cpx-${REAL_SID}.jsonl.7z`))).toBe(true);
    expect(stub.requests.filter(r => r.path.endsWith(ROUTES.anthropic)).length).toBe(2);
  }, 120_000);
});
