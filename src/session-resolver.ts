// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import type { Protocol } from './types';

export interface ResolvedSession {
  sid: string;
  protocol: Protocol | null;
}

const SID_RE = /^\/s\/([^/]+)(?:\/(v1\/.*))?$/;

export function sidFromPath(urlPath: string): string | null {
  const m = urlPath.match(SID_RE);
  return m ? m[1] : null;
}

export function protocolFromPath(urlPath: string): Protocol | null {
  // /responses 后缀识别：provider 隧道路径保真，根路径 base_url（无 /v1
  // 前缀）的 responses provider 请求形如 /<providerId>/responses——codex
  // 对 responses wire 恒追加 /responses 后缀，按后缀识别与 /v1 形态等价
  // （server.ts 的路由门同步放行该形态）。
  if (urlPath.includes('/v1/responses') || /\/responses\/?$/.test(urlPath)) return 'responses';
  if (urlPath.includes('/v1/messages') || urlPath.includes('/messages')) return 'anthropic';
  if (urlPath.includes('/v1/chat/completions') || urlPath.includes('/chat/completions')) return 'openai';
  return null;
}

function fingerprintUserMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return null;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const m = msg as { role?: string; content?: unknown };
    if (m.role !== 'user') continue;
    const text = extractUserText(m.content);
    if (text) return hash(text.slice(0, 500));
  }
  return null;
}

function extractUserText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (block && typeof block === 'object') {
      const b = block as { type?: string; text?: string };
      if (b.type === 'text' && typeof b.text === 'string') return b.text;
    }
  }
  return null;
}

function hash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return 'fp-' + (h >>> 0).toString(16).padStart(8, '0');
}

export interface ResolveResult {
  sid: string;
  protocol: Protocol | null;
}

// claude-code declares its REAL session id on every request via this header
// (mirrored in body metadata.user_id — verified identical). Routing by it over
// the env-pinned default names capture files by claude's own session id, so
// proxy captures and claude's native jsonl join 1:1; /resume switching ids
// mid-run rolls to a new capture file naturally. Subagent requests carry the
// MAIN session id (verified), so subagent routing stays on the emitter's
// system-prompt check — orthogonal to sid resolution.
const CLAUDE_SID_HEADER = 'x-claude-code-session-id';
// dsh（DeepSeek Harness）与 claude 同为 Anthropic Messages 协议，会话 id 走
// 自己的 header（已验证 dsh 每个模型请求都带）。它让捕获文件与 dsh 原生 session
// （~/.dsh/sessions/…/session-<uuid>）1:1 对应；缺失时回落 pinned sid。
const DSH_SID_HEADER = 'x-deepseek-harness-session-id';
// 真正的串尾锚：JS 的 `$` 会匹配「末尾换行符之前」，`abc\n` 能通过校验——
// 用 `(?![\s\S])`（后面再无任何字符）收尾，换行/control 字符一律拒绝。
const SAFE_SID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?![\s\S])/;

/**
 * sid 安全谓词 —— 任何【流入文件路径】的 sid 都必须先过这里。
 *
 * 只允许字母数字开头 + 字母数字/点/下划线/连字符(不含 `/`、不以 `.` 开头),
 * 因此 `../x`、`a/b` 这类会被拒绝。既有防线:header sid(本文件)、
 * claude 的 subId(md5)、dsh 的 childId(resolver 校验)。dsh 的 parentSession
 * 来自请求 body,属不可信 wire 数据,同样必须过这里。
 */
export function isSafeSid(sid: string | null | undefined): sid is string {
  return typeof sid === 'string' && SAFE_SID.test(sid);
}

export function resolveSession(
  urlPath: string,
  headerGet: (name: string) => string | null,
  body: unknown,
  defaultSid?: string
): ResolveResult {
  const protocol = protocolFromPath(urlPath);

  const claudeSid = protocol === 'anthropic' ? headerGet(CLAUDE_SID_HEADER) : null;
  if (claudeSid && SAFE_SID.test(claudeSid)) {
    return { sid: claudeSid, protocol };
  }

  const dshSid = protocol === 'anthropic' ? headerGet(DSH_SID_HEADER) : null;
  if (dshSid && SAFE_SID.test(dshSid)) {
    return { sid: dshSid, protocol };
  }

  // opencode declares its session id via x-session-id on EVERY request, and
  // child sessions additionally carry x-parent-session-id (routed in the
  // emitter). Same pattern as claude's header: --continue/--session resume
  // keeps the id (capture appends), --fork/new mints one (new capture file).
  // Verified on opencode 1.17.9.
  const openaiSid = protocol === 'openai' ? headerGet('x-session-id') : null;
  if (openaiSid && SAFE_SID.test(openaiSid)) {
    return { sid: openaiSid, protocol };
  }

  // Per-session port mode: proxy started with a pinned session id.
  // No path/header/fingerprint needed — this port IS this session.
  if (defaultSid) {
    return { sid: defaultSid, protocol };
  }

  // 无钉定 sid 的兜底：header / 路径里的 sid 与上面两条 header 路径走同一条
  // 校验——不合法的值不能当 sid 用（它会进捕获文件路径），退回指纹 / 匿名。
  const headerSid = headerGet('x-session-id');
  const pathSid = sidFromPath(urlPath);

  let sid: string | null = isSafeSid(headerSid) ? headerSid : isSafeSid(pathSid) ? pathSid : null;
  if (!sid) {
    sid = fingerprintUserMessage(body);
  }
  if (!sid) {
    sid = 'anon-' + (Date.now() % 0xffffffff).toString(16);
  }

  return { sid, protocol };
}
