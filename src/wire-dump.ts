// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd
// This program is free software, you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You should not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 原始 wire 落盘（协议观测 / 排障专用，CONTEXT_PROXY_DUMP_DIR=/path 开启）：
// 每个被代理的调用写一对 <seq>-request.json + <seq>-response.txt。与捕获管线
// （PROXY_DIR → emitter）完全分离——这是回答「wire 上到底发了什么」的调试
// 工具，不参与任何 emitter 消费。
//
// 排障价值在「形状」（头名、事件序列、字段结构），不在密钥明文。dump 曾经
// 逐字保留 url 与 body：request.path 的查询串（?key=…）、body 里非标准鉴权
// 字段、响应体回显的键（OpenAI 的 "Incorrect API key provided: sk-…"）都会
// 原样落盘，等于给密钥另开了一个落盘面。这里所有写出的文本一律先过
// redactor（与捕获管线同一套规则）：
//   · url（查询串）与响应体 —— 字符串层规则（redactString）
//   · headers —— 敏感头名整值打码，其余头值过字符串层规则
//   · body —— 能解析成 JSON 的走结构层（键名命中）+ 字符串层，否则只走字符串层
// 脱敏之后再做大小截断：先截断会把密钥切成半截，留下无法识别的明文。

import fs from 'node:fs';
import path from 'node:path';
import { redactString, redactInPlace } from './redactor';

// 请求体与 SSE 响应都可能很大（真机单会话 386 请求 / 18M tokens）：观测
// 目标是事件形状而非全量内容，超限截断保内存（按字符计，中文内容字节数
// 约为字符数 3 倍，量级足够）。
export const DUMP_BODY_CAP = 8 * 1024 * 1024;

// 整值打码的头名：鉴权 / 会话类头。比 redactor 的键名表宽——header 名里
// 出现 token / key / session 这类词的头，值没有排障价值，一律不给明文。
const SENSITIVE_HEADER_NAME = /authorization|cookie|api-key|api_key|token|session|key/i;

function capText(text: string): string {
  return text.length > DUMP_BODY_CAP
    ? `${text.slice(0, DUMP_BODY_CAP)}\n…[dump truncated at ${DUMP_BODY_CAP} chars]`
    : text;
}

/** body 脱敏：JSON 走结构层 + 字符串层；非 JSON 只走字符串层。 */
export function redactDumpBody(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return redactString(body);
  }
  if (parsed === null || typeof parsed !== 'object') return redactString(body);
  redactInPlace(parsed);
  return JSON.stringify(parsed);
}

/** headers 脱敏：敏感头名整值 '***'，其余头值过字符串层规则。 */
export function redactDumpHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_NAME.test(k)) {
      out[k] = '***';
    } else if (Array.isArray(v)) {
      out[k] = v.map((x) => redactString(String(x)));
    } else {
      out[k] = redactString(String(v));
    }
  }
  return out;
}

export interface WireDumpRequest {
  method?: string;
  url: string;
  headers: Record<string, unknown>;
  /** 解码后的请求体（gzip/zstd 已还原的可读形态）。 */
  body: string;
}

export class WireDumper {
  private seq = 0;

  constructor(private readonly dir: string) {}

  /** 写 <seq>-request.json，返回 seq（供配对的响应 dump 使用）。 */
  request(req: WireDumpRequest): string {
    const seq = String(++this.seq).padStart(4, '0');
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, `${seq}-request.json`), JSON.stringify({
        seq,
        method: req.method,
        // 查询串里的 ?key= / &api-key= 等（redactor 的 URL query 规则）
        url: redactString(req.url),
        headers: redactDumpHeaders(req.headers),
        body: capText(redactDumpBody(req.body)),
      }, null, 2));
    } catch { /* best-effort：dump 失败绝不影响代理 */ }
    return seq;
  }

  /** 写 <seq>-response.txt（响应体同样过字符串层规则）。 */
  response(seq: string, status: number, contentType: string, text: string): void {
    try {
      fs.writeFileSync(path.join(this.dir, `${seq}-response.txt`), `HTTP ${status}  content-type: ${contentType}\n\n${capText(redactString(text))}`);
    } catch { /* best-effort */ }
  }
}
