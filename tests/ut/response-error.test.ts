// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import { describe, it, expect } from 'vitest';
import { responseErrorFromBody, responseErrorFromJson, EXCERPT_CAP } from '../../src/response-error';
import { createReassembler } from '../../src/stream-reassembler';

describe('上游失败响应的原因提取', () => {
  it('anthropic 错误体：读出类别和原因', () => {
    const e = responseErrorFromBody(503, JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
    expect(e).toEqual({ type: 'overloaded_error', message: 'Overloaded', excerpt: null });
  });

  it('openai 错误体：读出类别和原因，error 是字符串时原因就是它', () => {
    expect(responseErrorFromBody(429, JSON.stringify({ error: { message: 'Rate limit reached', type: 'rate_limit_error', code: 429 } })))
      .toEqual({ type: 'rate_limit_error', message: 'Rate limit reached', excerpt: null });
    expect(responseErrorFromBody(401, JSON.stringify({ error: 'Invalid API key' })))
      .toEqual({ type: null, message: 'Invalid API key', excerpt: null });
  });

  it('鉴权失败：错误里没有类别时只有原因', () => {
    expect(responseErrorFromBody(401, JSON.stringify({ error: { message: 'invalid x-api-key' } })))
      .toEqual({ type: null, message: 'invalid x-api-key', excerpt: null });
  });

  it('responses 整体失败：错误挂在 response.error 下', () => {
    const e = responseErrorFromJson({ type: 'response.failed', response: { error: { code: 'server_error', message: 'The server had an error' } } });
    expect(e).toEqual({ type: 'server_error', message: 'The server had an error', excerpt: null });
  });

  it('兼容网关：原因直接放在顶层', () => {
    expect(responseErrorFromBody(502, JSON.stringify({ status: 502, message: 'Bad Gateway' })))
      .toEqual({ type: null, message: 'Bad Gateway', excerpt: null });
    expect(responseErrorFromBody(500, JSON.stringify({ title: 'Internal Server Error', detail: 'upstream connect error' })))
      .toEqual({ type: null, message: 'upstream connect error', excerpt: null });
  });

  it('不是 JSON 的失败响应（HTML 错误页）：保留开头一段原文', () => {
    const e = responseErrorFromBody(504, '<html>\n  <body>Gateway Timeout</body>\n</html>');
    expect(e).toEqual({ type: null, message: null, excerpt: '<html> <body>Gateway Timeout</body> </html>' });
    const long = responseErrorFromBody(500, 'x'.repeat(EXCERPT_CAP + 40));
    expect(long?.excerpt?.endsWith('…')).toBe(true);
    expect(long?.excerpt?.length).toBe(EXCERPT_CAP + 1);
  });

  it('正常的 2xx 响应不算错误', () => {
    expect(responseErrorFromBody(200, JSON.stringify({ id: 'msg_1', content: [] }))).toBeNull();
    expect(responseErrorFromBody(200, '')).toBeNull();
  });

  it('2xx 但响应体是错误形状：按错误记录', () => {
    expect(responseErrorFromBody(200, JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'boom' } })))
      .toEqual({ type: 'api_error', message: 'boom', excerpt: null });
  });

  it('anthropic 流里的 error 事件', () => {
    const r = createReassembler('anthropic');
    r.feed('event: message_start\ndata: {"type":"message_start","message":{"model":"m"}}\n\n');
    r.feed('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');
    expect(r.result().error).toEqual({ type: 'overloaded_error', message: 'Overloaded', excerpt: null });
  });

  it('openai 流里的 error 字段', () => {
    const r = createReassembler('openai');
    r.feed('data: {"error":{"message":"Rate limit","type":"rate_limit_error"}}\n\n');
    expect(r.result().error).toEqual({ type: 'rate_limit_error', message: 'Rate limit', excerpt: null });
  });

  it('responses 流里的 error 与 response.failed 事件', () => {
    const r = createReassembler('responses');
    r.feed('event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"server_error","message":"oops"}}}\n\n');
    expect(r.result().error).toEqual({ type: 'server_error', message: 'oops', excerpt: null });
    const r2 = createReassembler('responses');
    r2.feed('event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"bad"}}\n\n');
    expect(r2.result().error).toEqual({ type: 'invalid_request_error', message: 'bad', excerpt: null });
  });

  it('正常事件不会被当成错误', () => {
    const r = createReassembler('anthropic');
    r.feed('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n');
    r.feed('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n');
    expect(r.result().error).toBeNull();
    const o = createReassembler('openai');
    o.feed('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    expect(o.result().error).toBeNull();
  });
});
