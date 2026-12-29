// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 代理直起层的流生命周期（被测物 = server.ts 本身，不经 cpx-cli）：
//   ① 上游中途断流：修复前读循环的异常被吞掉、照常 res.end()——客户端看到
//      的是一个内容被截断的「正常 200」，SDK 不重试、输出静默缺失。现在
//      销毁连接让客户端收到传输错误，并且已收到的部分先落盘再断开。
//   ② 客户端断开：代理不再替一个已经离开的客户端把上游读到底（省上游
//      token），进行中的记录立刻按已收部分落盘。
//   ③ 代理收到 SIGTERM 时仍有流式请求在进行：宽限期内等它写盘；到期仍未
//      结束则取消上游读取，按已收部分落盘后退出（修复前 SIGTERM 直接杀
//      进程，进行中的记录整条丢失）。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSandbox, type Sandbox } from './harness/sandbox';
import { startUpstreamStub, sseBody, type UpstreamStub } from './harness/upstream-stub';
import { spawnProxy, type ProxyHandle } from './harness/session';
import { readCaptureLines } from './harness/capture';
import { ENV, ROUTES } from './harness/constants';

let sandbox: Sandbox;
let stub: UpstreamStub;
const proxies: ProxyHandle[] = [];

beforeAll(async () => {
  sandbox = createSandbox('cpx-stream-lifecycle-');
  stub = await startUpstreamStub();
});

afterAll(async () => {
  for (const p of proxies) { try { p.kill(); } catch { /* gone */ } }
  sandbox.cleanup();
  return stub.close();
});

const delta = (text: string) => sseBody([{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }]);
const startEv = sseBody([{ type: 'message_start', message: { model: 'claude-opus-x', usage: { input_tokens: 5 } } }]);
// 重组器按 content_block_start 开启文本块——没有它 delta 无处累加，落盘文本为空
const blockStart = sseBody([{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }]);
const finishEvents = [
  sseBody([{ type: 'content_block_stop', index: 0 }]),
  sseBody([{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }]),
  sseBody([{ type: 'message_stop' }]),
];

async function startProxy(sid: string): Promise<ProxyHandle> {
  const p = await spawnProxy(sandbox, { sid, upstreams: { [ENV.ANTHROPIC_UPSTREAM]: stub.url } });
  proxies.push(p);
  return p;
}

function post(proxy: ProxyHandle, signal?: AbortSignal): Promise<Response> {
  return fetch(`${proxy.url}${ROUTES.anthropic}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-x', max_tokens: 64, stream: true, messages: [{ role: 'user', content: '流生命周期' }] }),
    signal,
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred: () => boolean, ms = 10_000, step = 50): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timeout');
    await sleep(step);
  }
}

/** 代理落盘的 assistant 文本（pinned sid 的主捕获文件）。 */
async function capturedText(sid: string): Promise<{ text: string; lines: number }> {
  await waitUntil(() => {
    try { return readCaptureLines(sandbox, sid).some((l) => l.type === 'assistant'); } catch { return false; }
  });
  const lines = readCaptureLines(sandbox, sid);
  const assistant = lines.find((l) => l.type === 'assistant') as { message: { content: Array<{ text?: string }> } };
  return { text: assistant.message.content.map((b) => b.text ?? '').join(''), lines: lines.length };
}

describe('cpx 代理直起层：流式响应的生命周期', () => {
  it('① 上游中途断流：客户端收到传输错误（不是截断的 200），已收部分落盘', async () => {
    const SID = 'e2e-stream-abort';
    const sent = [startEv, blockStart, delta('第一段'), delta('第二段')];
    stub.script(ROUTES.anthropic, { kind: 'abort', chunks: sent, chunkDelayMs: 100 });
    const proxy = await startProxy(SID);

    const res = await post(proxy);
    expect(res.status).toBe(200); // 头已发出：状态码改不了，所以必须断连接
    let rejected = false;
    let body = '';
    try {
      body = await res.text();
    } catch {
      rejected = true; // 修复前：这里正常返回，body 以第二段戛然而止
    }
    expect(rejected, `client should see a transport error, got a "complete" 200 body:\n${body}`).toBe(true);
    expect(body).not.toContain('message_stop');

    // 记录在断开之前已经落盘（agent 可能立刻重试并退出）
    const cap = await capturedText(SID);
    expect(cap.text).toContain('第一段');
    expect(cap.text).toContain('第二段');
    expect(cap.text).not.toContain('message_stop');
  }, 60_000);

  it('② 客户端断开：代理取消上游读取（不替死连接读完），记录按已收部分落盘', async () => {
    const SID = 'e2e-stream-client-gone';
    const N = 40;
    stub.script(ROUTES.anthropic, { kind: 'chunks', chunks: [startEv, blockStart, ...Array.from({ length: N }, (_, i) => delta(`块${i}`)), ...finishEvents], chunkDelayMs: 150 });
    const proxy = await startProxy(SID);

    const ac = new AbortController();
    const res = await post(proxy, ac.signal);
    const reader = res.body!.getReader();
    // 等客户端真的收到文本 delta 再断开：此时代理侧已转发过内容，
    // 「已收部分」才是非空的（只收到 message_start 就断开，空记录即正确结果）
    const decoder = new TextDecoder();
    let seen = '';
    while (!seen.includes('块0')) seen += decoder.decode((await reader.read()).value, { stream: true });
    ac.abort();

    // 上游观察到下游断开，且远早于它自然写完（(N+4)×150ms ≈ 6.6s）
    const t0 = Date.now();
    await waitUntil(() => stub.cancelled.some((p) => p.includes(ROUTES.anthropic)));
    expect(Date.now() - t0).toBeLessThan(3_000);

    // 已收部分落盘：有内容、但不满
    const cap = await capturedText(SID);
    expect(cap.text).toMatch(/块\d/);
    expect(cap.text).not.toContain(`块${N - 1}`);
    expect(cap.text).not.toContain('message_stop');
  }, 60_000);

  it('③a SIGTERM 时有流在进行、宽限期内结束：等记录完整落盘再退出，客户端收到完整流', async () => {
    const SID = 'e2e-shutdown-grace';
    const chunks = [startEv, blockStart, ...Array.from({ length: 5 }, (_, i) => delta(`块${i}`)), ...finishEvents];
    stub.script(ROUTES.anthropic, { kind: 'chunks', chunks, chunkDelayMs: 300 });
    const proxy = await startProxy(SID);

    const res = await post(proxy);
    const bodyPromise = res.text();
    await waitUntil(() => stub.requests.some((r) => r.path.includes(ROUTES.anthropic)));
    await sleep(350); // 第一块已到，流仍在进行
    const t0 = Date.now();
    proxy.kill();
    const exit = await proxy.exited;
    const elapsed = Date.now() - t0;
    expect(exit.code).toBe(0);
    expect(elapsed).toBeGreaterThan(300); // 没有立刻退：等了进行中的流
    expect(elapsed).toBeLessThan(4_500); // 且在宽限期内随流结束而退出
    expect(await bodyPromise).toContain('message_stop');
    expect((await capturedText(SID)).text).toBe('块0块1块2块3块4');
  }, 60_000);

  it('③b SIGTERM 时流迟迟不结束：宽限期（5s）到期取消上游读取，按已收部分落盘后退出', async () => {
    const SID = 'e2e-shutdown-hard';
    const N = 80; // 80 × 150ms = 12s，远超宽限期
    stub.script(ROUTES.anthropic, { kind: 'chunks', chunks: [startEv, blockStart, ...Array.from({ length: N }, (_, i) => delta(`块${i}`)), ...finishEvents], chunkDelayMs: 150 });
    const proxy = await startProxy(SID);

    const res = await post(proxy);
    const bodyPromise = res.text().then(() => 'completed', (e: Error) => `rejected: ${e.message}`);
    await waitUntil(() => stub.requests.some((r) => r.path.includes(ROUTES.anthropic)));
    await sleep(400);
    const t0 = Date.now();
    proxy.kill();
    const exit = await proxy.exited;
    const elapsed = Date.now() - t0;
    expect(exit.code, '宽限到期后代理必须自行退出（不能无限等）').toBe(0);
    expect(elapsed).toBeGreaterThan(4_500);
    expect(elapsed).toBeLessThan(9_000);
    // 客户端被告知传输失败（不是被静默截断的 200）
    expect(await bodyPromise).toMatch(/^rejected/);
    // 进行中的记录按已收部分落盘——修复前整条丢失
    const cap = await capturedText(SID);
    const got = (cap.text.match(/块\d+/g) ?? []).length;
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThan(N);
    expect(cap.text).not.toContain('message_stop');
    // 停机后不再接入新连接
    await expect(post(proxy)).rejects.toThrow();
  }, 60_000);
});
