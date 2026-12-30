// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// You may refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 上游失败响应的原因落盘（真实代理进程 + 假上游，读抓取文件验证）：
//   ① 非流式 429（openai 风格错误体）→ 记录里带类别和原因
//   ② 流式 503（状态码 4xx/5xx，响应体是 JSON 不是事件流）→ 同样读出原因
//   ③ 200 的流里夹一个 error 事件 → 记录里带原因，且不影响正常转发
//   ④ 错误原因里回显了请求的密钥 → 落盘前脱敏
//   ⑤ 正常响应 → 记录里没有 error 字段

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSandbox, type Sandbox } from './harness/sandbox';
import { startUpstreamStub, sseBody, type UpstreamStub, type UpstreamScript } from './harness/upstream-stub';
import { readCaptureLines, assertNoSecrets } from './harness/capture';
import { spawnProxy, type ProxyHandle } from './harness/session';
import { ENV, ROUTES } from './harness/constants';

let sandbox: Sandbox;
let stub: UpstreamStub;
const proxies: ProxyHandle[] = [];

beforeAll(async () => {
  sandbox = createSandbox('cpx-upstream-error-');
  stub = await startUpstreamStub();
});

afterAll(() => {
  for (const p of proxies) p.kill();
  sandbox.cleanup();
  return stub.close();
});

async function startProxy(sid: string): Promise<ProxyHandle> {
  const p = await spawnProxy(sandbox, { sid, upstreams: { [ENV.ANTHROPIC_UPSTREAM]: stub.url } });
  proxies.push(p);
  return p;
}

function post(proxy: ProxyHandle, stream: boolean, apiKey = 'sk-test-upstream-error-0001'): Promise<Response> {
  return fetch(`${proxy.url}${ROUTES.anthropic}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ model: 'claude-opus-x', max_tokens: 64, stream, messages: [{ role: 'user', content: '触发失败' }] }),
  });
}

interface RoundLine { type: string; x_lake?: { data: Record<string, unknown> } }

async function assistantRound(sid: string): Promise<Record<string, unknown>> {
  let lines: RoundLine[] = [];
  for (let i = 0; i < 100; i++) {
    try {
      lines = readCaptureLines(sandbox, sid) as RoundLine[];
      if (lines.some((l) => l.type === 'assistant')) break;
    } catch { /* 文件还没写出来 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const round = lines.find((l) => l.type === 'assistant');
  expect(round, `抓取文件里没有 assistant 行：${JSON.stringify(lines).slice(0, 300)}`).toBeTruthy();
  return round!.x_lake!.data;
}

describe('上游失败响应的原因落盘', () => {
  it('① 非流式 429：记录里带类别和原因', async () => {
    const sid = 'e2e-err-nonstream';
    stub.script(ROUTES.anthropic, {
      kind: 'json', status: 429,
      body: { error: { message: 'Rate limit reached for requests', type: 'rate_limit_error', code: 429 } },
    });
    const proxy = await startProxy(sid);
    const res = await post(proxy, false);
    expect(res.status).toBe(429);
    expect((await res.json() as { error: { type: string } }).error.type).toBe('rate_limit_error');

    const data = await assistantRound(sid);
    expect(data.status).toBe(429);
    expect(data.error).toEqual({ type: 'rate_limit_error', message: 'Rate limit reached for requests', excerpt: null });
  }, 60_000);

  it('② 流式 503：响应体不是事件流也能读出原因', async () => {
    const sid = 'e2e-err-stream-503';
    stub.script(ROUTES.anthropic, {
      kind: 'raw', status: 503, headers: { 'content-type': 'text/event-stream' },
      body: JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
    });
    const proxy = await startProxy(sid);
    const res = await post(proxy, true);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('Overloaded');

    const data = await assistantRound(sid);
    expect(data.status).toBe(503);
    expect(data.error).toEqual({ type: 'overloaded_error', message: 'Overloaded', excerpt: null });
  }, 60_000);

  it('③ 200 的流里夹 error 事件：记下原因，转发不受影响', async () => {
    const sid = 'e2e-err-in-stream';
    const text: UpstreamScript = {
      kind: 'sse',
      text: sseBody([
        { type: 'message_start', message: { model: 'claude-opus-x', usage: { input_tokens: 5 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '先回了半句' } },
        { type: 'error', error: { type: 'api_error', message: 'Internal server error' } },
      ]),
    };
    stub.script(ROUTES.anthropic, text);
    const proxy = await startProxy(sid);
    const res = await post(proxy, true);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Internal server error');

    const data = await assistantRound(sid);
    expect(data.status).toBe(200);
    expect(data.error).toEqual({ type: 'api_error', message: 'Internal server error', excerpt: null });
  }, 60_000);

  it('④ 错误原因里回显了密钥：落盘前脱敏', async () => {
    const sid = 'e2e-err-secret';
    // 真实密钥的长度（脱敏规则只认 sk- 后至少 28 位，更短的测试串不代表真实情况）
    const secret = 'sk-live-abcdef0123456789abcdef0123456789';
    stub.script(ROUTES.anthropic, {
      kind: 'json', status: 401,
      body: { type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${secret}` } },
    });
    const proxy = await startProxy(sid);
    const res = await post(proxy, false, secret);
    expect(res.status).toBe(401);

    await assistantRound(sid);
    assertNoSecrets(sandbox, sid, [secret]);
    const round = (readCaptureLines(sandbox, sid) as RoundLine[]).find((l) => l.type === 'assistant')!;
    const err = round.x_lake!.data.error as { type: string; message: string };
    expect(err.type).toBe('authentication_error');
    expect(err.message).not.toContain(secret);
    expect(err.message).toContain('invalid x-api-key');
  }, 60_000);

  it('⑥ 流式 503 错误体尾部多字节序列被截断：flush 的替换字符保留在 excerpt', async () => {
    const sid = 'e2e-err-truncated-tail';
    // "错" 的 UTF-8 为 E9 94 99，只发前两字节 E9 94 就收尾——尾段 flush 产出
    // 替换字符 U+FFFD，应并入 errorBody（重组器看到的尾段含它，excerpt 也应含它）。
    const body = Buffer.concat([Buffer.from('overload '), Buffer.from([0xe9, 0x94])]);
    stub.script(ROUTES.anthropic, {
      kind: 'raw', status: 503, headers: { 'content-type': 'text/plain' }, body,
    });
    const proxy = await startProxy(sid);
    const res = await post(proxy, true);
    expect(res.status).toBe(503);

    const data = await assistantRound(sid);
    expect(data.status).toBe(503);
    expect(data.error).toMatchObject({ type: null, message: null });
    expect(data.error.excerpt).toContain('\uFFFD');
  }, 60_000);

  it('⑤ 正常响应：记录里没有 error 字段', async () => {
    const sid = 'e2e-err-ok';
    stub.script(ROUTES.anthropic, {
      kind: 'sse',
      text: sseBody([
        { type: 'message_start', message: { model: 'claude-opus-x', usage: { input_tokens: 5 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '一切正常' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ]),
    });
    const proxy = await startProxy(sid);
    const res = await post(proxy, true);
    expect(res.status).toBe(200);
    await res.text();

    const data = await assistantRound(sid);
    expect(data.status).toBe(200);
    expect('error' in data).toBe(false);
  }, 60_000);
});
