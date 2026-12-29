// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 原始 wire 落盘的脱敏（CONTEXT_PROXY_DUMP_DIR 排障工具的密钥泄漏修复）：
// dump 曾经逐字保留 url / headers / body / 响应体——request.path 的查询串、
// body 里非标准鉴权字段、响应体回显的键都会原样落盘，等于给密钥另开了一个
// 落盘面。现在写出的每个字段都先过 redactor（与捕获管线同一套规则）。
// 同时锁另一面：排障需要的形状（头名、字段结构、token 计数）不能被误伤。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WireDumper, redactDumpBody, redactDumpHeaders, DUMP_BODY_CAP } from '../../src/wire-dump.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-wire-dump-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// 形态各异、彼此不共享前缀的样例密钥（任一出现在 dump 里都算泄漏）
const KEYS = {
  apiKey: 'sk-ant-api03-AbCdEf1234567890aBcDeF',
  authToken: 'at-9fZQ7cLm2VbN4xR8pKd1YwEs5TgH',
  serviceSecret: 'svc_4TqW8eRt2YuI6oPa3sDf7GhJ',
  urlKey: 'AIzaSyA1234567890abcdefghijklmnopqrs',
};

describe('redactDumpBody / redactDumpHeaders（纯函数面）', () => {
  it('JSON body：键名命中的字段全部打码——包括「服务名 + 凭据类型」的自定义键', () => {
    const out = JSON.parse(redactDumpBody(JSON.stringify({
      api_key: KEYS.apiKey,
      ANTHROPIC_AUTH_TOKEN: KEYS.authToken,
      MY_SERVICE_SECRET: KEYS.serviceSecret,
      nested: { openrouterKey: 'sk-or-v1-9a8b7c6d5e4f3a2b1c0d' },
    })));
    const flat = JSON.stringify(out);
    for (const k of Object.values(KEYS)) expect(flat).not.toContain(k);
    expect(out.ANTHROPIC_AUTH_TOKEN).not.toBe(KEYS.authToken);
    expect(out.MY_SERVICE_SECRET).not.toBe(KEYS.serviceSecret);
  });

  it('排障需要的形状不误伤：max_tokens / 裸 token / 裸 key / token 计数 / 普通字段', () => {
    const body = {
      model: 'glm-4.7', max_tokens: 4096,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      tool: { key: 'cache-key-plain-value', token: 'a-plain-token-field-value' },
      token_limit: 100, secret_name: 'primary',
    };
    expect(JSON.parse(redactDumpBody(JSON.stringify(body)))).toEqual(body);
  });

  it('非 JSON body 只走字符串层规则（厂家前缀键 / Bearer / env 回显仍打码）', () => {
    const raw = `Authorization: Bearer ${KEYS.apiKey}\nANTHROPIC_API_KEY=${KEYS.apiKey}\nplain text stays`;
    const out = redactDumpBody(raw);
    expect(out).not.toContain(KEYS.apiKey);
    expect(out).toContain('plain text stays');
  });

  it('headers：鉴权 / 会话类头整值打码，其余头值过字符串层', () => {
    const out = redactDumpHeaders({
      authorization: `Bearer ${KEYS.apiKey}`,
      'x-api-key': KEYS.apiKey,
      'x-session-id': 'ses_123',
      cookie: 'session=abc',
      'content-type': 'application/json',
      'user-agent': `opencode/1.0 key=${KEYS.urlKey}`,
      'accept': ['application/json', 'text/plain'],
    });
    expect(out.authorization).toBe('***');
    expect(out['x-api-key']).toBe('***');
    expect(out['x-session-id']).toBe('***');
    expect(out.cookie).toBe('***');
    expect(out['content-type']).toBe('application/json');
    expect(JSON.stringify(out)).not.toContain(KEYS.apiKey);
    expect(JSON.stringify(out)).not.toContain(KEYS.urlKey);
    expect(out.accept).toEqual(['application/json', 'text/plain']);
  });
});

describe('WireDumper（落盘面：读回文件逐字节 grep）', () => {
  function readDump(name: string): string {
    return fs.readFileSync(path.join(dir, name), 'utf8');
  }

  it('request + response 落盘后，任何样例密钥都不在文件里', () => {
    const dumper = new WireDumper(dir);
    const seq = dumper.request({
      method: 'POST',
      url: `/v1/messages?key=${KEYS.urlKey}&model=x`,
      headers: { authorization: `Bearer ${KEYS.apiKey}`, 'x-session-id': 'ses_123', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'm', max_tokens: 8,
        api_key: KEYS.apiKey,
        ANTHROPIC_AUTH_TOKEN: KEYS.authToken,
        MY_SERVICE_SECRET: KEYS.serviceSecret,
        messages: [{ role: 'user', content: '你好' }],
      }),
    });
    // 上游错误体回显键（OpenAI 的真实形态）
    dumper.response(seq, 401, 'application/json', `{"error":{"message":"Incorrect API key provided: ${KEYS.apiKey}"}}`);

    expect(seq).toBe('0001');
    const req = readDump('0001-request.json');
    const res = readDump('0001-response.txt');
    for (const k of Object.values(KEYS)) {
      expect(req, `request dump leaked ${k.slice(0, 8)}…`).not.toContain(k);
      expect(res, `response dump leaked ${k.slice(0, 8)}…`).not.toContain(k);
    }
    // 形状保留：头名、url 路径、字段结构、普通内容
    const parsed = JSON.parse(req);
    expect(parsed.method).toBe('POST');
    expect(parsed.headers.authorization).toBe('***');
    expect(parsed.headers['content-type']).toBe('application/json');
    expect(parsed.url).toContain('/v1/messages?');
    expect(parsed.body).toContain('"max_tokens":8');
    expect(parsed.body).toContain('你好');
    expect(res).toContain('HTTP 401');
    expect(res).toContain('Incorrect API key provided');
  });

  it('序号递增、成对命名；dump 目录不存在时自动创建', () => {
    const nested = path.join(dir, 'not', 'yet', 'created');
    const dumper = new WireDumper(nested);
    expect(dumper.request({ url: '/v1/messages', headers: {}, body: '{}' })).toBe('0001');
    expect(dumper.request({ url: '/v1/messages', headers: {}, body: '{}' })).toBe('0002');
    expect(fs.readdirSync(nested).sort()).toEqual(['0001-request.json', '0002-request.json']);
  });

  it('超大 body 脱敏之后再截断（先截断会把密钥切成无法识别的半截）', () => {
    const dumper = new WireDumper(dir);
    const padding = 'x'.repeat(DUMP_BODY_CAP + 10);
    const seq = dumper.request({ url: '/v1/messages', headers: {}, body: `{"padding":"${padding}","api_key":"${KEYS.apiKey}"}` });
    const out = readDump(`${seq}-request.json`);
    expect(out).toContain('[dump truncated');
    expect(out).not.toContain(KEYS.apiKey);
  });
});
