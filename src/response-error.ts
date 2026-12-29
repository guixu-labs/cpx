// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 上游失败响应的原因提取。
//
// 限流、鉴权失败、网关报错时，上游回的是 4xx / 5xx 加一段错误体；流式响应
// 也可能在 200 的流里夹一个 error 事件。以前抓取记录只留状态码，排查时要
// 重新复现才知道原因。这里把错误体里「错误的类别」和「给人看的一句话」读
// 出来，交给 server.ts 写进记录的 response.error。
//
// 三种协议的错误体形状不同，按出现的字段依次识别，不依赖状态码：
//   anthropic / responses: {"type":"error","error":{"type":"overloaded_error","message":"..."}}
//   responses 整体失败:   {"type":"response.failed","response":{"error":{"code":"...","message":"..."}}}
//   openai:               {"error":{"message":"...","type":"...","code":"..."}}
//                         {"error":"..."}
//   兼容网关的常见写法:    {"message":"..."} / {"detail":"..."} / {"title":"..."}
// 都对不上时保留响应体开头的一段原文（excerpt），好过什么都不留。

/** 记录里保存的上游错误。type 是错误类别，message 是给人看的一句话，
 *  excerpt 是响应体开头的原文（只在前面两样都读不出来时才有）。 */
export interface ResponseError {
  type: string | null;
  message: string | null;
  excerpt: string | null;
}

/** excerpt 的长度上限：错误体通常几十到几百字节，超长的多半是 HTML 错误页。 */
export const EXCERPT_CAP = 500;

/** 流式 / 非流式响应体缓冲的上限，只用于失败响应，正常响应不经过这里。 */
export const ERROR_BODY_CAP = 16 * 1024;

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

function makeExcerpt(text: string): string | null {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  return flat.length > EXCERPT_CAP ? `${flat.slice(0, EXCERPT_CAP)}…` : flat;
}

function fromErrorObject(obj: unknown): ResponseError | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const e = obj as Record<string, unknown>;
  const type = str(e.type) ?? str(e.code) ?? str(e.kind) ?? null;
  const message = str(e.message) ?? str(e.detail) ?? str(e.title) ?? null;
  if (!type && !message) return null;
  return { type, message, excerpt: null };
}

/** 从已经解析成对象的响应体或事件里读错误。不是错误形状时返回 null。 */
export function responseErrorFromJson(json: unknown): ResponseError | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const top = json as Record<string, unknown>;
  const kind = str(top.type);
  // anthropic 的 error 事件 / 错误体，responses 的 error 事件
  if (kind === 'error') return fromErrorObject(top.error) ?? { type: null, message: null, excerpt: makeExcerpt(JSON.stringify(top)) };
  // responses 的整体失败事件：错误挂在 response.error 下
  if (kind === 'response.failed') {
    const resp = top.response as Record<string, unknown> | undefined;
    return fromErrorObject(resp?.error) ?? { type: 'response.failed', message: null, excerpt: null };
  }
  // openai 的错误体与流里的 error 事件
  if ('error' in top) {
    if (typeof top.error === 'string') return { type: null, message: str(top.error), excerpt: null };
    return fromErrorObject(top.error);
  }
  // 兼容网关：没有包一层 error，直接把原因放在顶层（常带一个 4xx / 5xx 的 status）
  const topStatus = typeof top.status === 'number' ? top.status : typeof top.statusCode === 'number' ? top.statusCode : 0;
  if (topStatus >= 400 || 'detail' in top || 'title' in top) {
    return fromErrorObject(top);
  }
  return null;
}

/** 从完整的响应体文本里读错误。响应体本身不是错误形状时，4xx / 5xx 留一段
 *  原文（excerpt）；2xx 只有响应体是错误形状才算错误。 */
export function responseErrorFromBody(status: number, body: string): ResponseError | null {
  let json: unknown = null;
  try { json = JSON.parse(body); } catch { /* 不是 JSON（HTML 错误页、纯文本） */ }
  if (json !== null) {
    const parsed = responseErrorFromJson(json);
    if (parsed) return parsed;
  }
  if (status >= 400) {
    const excerpt = makeExcerpt(body);
    return excerpt ? { type: null, message: null, excerpt } : null;
  }
  return null;
}
