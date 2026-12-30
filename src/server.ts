// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { resolveSession, protocolFromPath } from './session-resolver';
import { requestBodyForCapture } from './request-body-decoder';
import { createReassembler, reassembleAnthropicJson, reassembleOpenAIJson, reassembleResponsesJson, type ReassembledResponse } from './stream-reassembler';
import { ERROR_BODY_CAP, responseErrorFromBody } from './response-error';
import { OrderedDispatcher } from './ordered-dispatch';
import { ensureProxyDir, sessionFilePath, appendSid } from './writer';
import { isSafeSid } from './session-resolver';
import { WireDumper, DUMP_BODY_CAP } from './wire-dump';
import { emit as claudeEmit } from './claude-emitter';
import { emit as opencodeEmit } from './opencode-emitter';
import { emit as codexEmit } from './codex-emitter';
import { redactRecord } from './redactor';
import { RunState, runStatePath } from './run-state';
import type { Protocol, ProxyRecord } from './types';

// Route a captured record to the right emitter. The two emitters are
// independent (no shared conversion logic) per the "two independent frameworks"
// rule; both produce the same extended claude-format so the single claude-jsonl
// adapter consumes either. First emit per sid lands in the <pinned>.sids
// manifest so cpx knows at exit which capture files this run produced.
const emittedSids = new Set<string>();
// 「无法归属」告警去重：同一个坏值逐请求出现时只说明一次
const unattributableWarned = new Set<string>();
function dispatchEmit(rec: ProxyRecord): void {
  // 落盘前清洗（唯一入口：所有 emitter 的数据都经这里进 jsonl）
  redactRecord(rec);
  // 会话标识前置校验：x-session-id / x-parent-session-id 是原始请求头，
  // emitter 直接拿它们拼子代理路径（<父sid>/subagents/<子id>）。合法的
  // 会话标识只有一处定义（session-resolver.isSafeSid），这里统一过一遍；
  // 不合法的值按「无法归属」处理：置空（记录退回主会话文件，不落盘到
  // 子代理目录，更不会落到捕获目录之外）并说明一次。writer 的路径 helper
  // 另有同一条校验兜底——任何绕过这里的调用点也拼不出越界路径。
  for (const kind of ['xSessionId', 'parentSessionId'] as const) {
    const v = rec[kind];
    if (v != null && !isSafeSid(v)) {
      if (!unattributableWarned.has(v)) {
        unattributableWarned.add(v);
        console.error(`[proxy] 记录无法归属到子代理：${kind} 不是合法的会话标识 ${JSON.stringify(v).slice(0, 80)}，已忽略该标识（记录按主会话落盘，不写子代理目录）`);
      }
      rec[kind] = null;
    }
  }
  // Child sessions file under their PARENT's tree (x-parent-session-id), so
  // only parent/main sids belong in the manifest cpx imports from.
  if (SESSION_ID && !rec.parentSessionId && !emittedSids.has(rec.sid)) {
    emittedSids.add(rec.sid);
    try { appendSid(SESSION_ID, rec.sid); } catch { /* best-effort */ }
  }
  if (rec.protocol === 'anthropic') claudeEmit(rec);
  else if (rec.protocol === 'responses') codexEmit(rec);
  else opencodeEmit(rec);
}

// 捕获记录按「请求到达序」落盘而非响应完成序（竞态与因果论证见
// ordered-dispatch.ts 头注：子代理首轮可能先于派发轮完成）。
const orderedDispatch = new OrderedDispatcher(dispatchEmit);
let arrivalCounter = 0;

// ── SIGTERM 收尾：把进行中的记录写盘再退出 ──────────────────────────
// cpx-cli 停代理（会话收尾 / `cpx status --kill`）发的是 SIGTERM。此前
// 代理没有任何信号处理，SIGTERM 直接杀进程：正在传输的流式记录（agent
// 已收到大半响应）整条丢失，cpx-cli 那边「先发 SIGTERM 再等 800ms」的
// 等待也就不起作用。现在：停止接入新连接 → 等进行中的请求把自己的记录
// 落盘（handleProxy 返回即已 submit）→ 退出。等待有上限：到期仍有请求
// 挂着（上游还在慢慢吐字、客户端也没断开），就取消这些请求的上游读取，
// 让它们按「已收到的部分」立即落盘，然后再给一段硬上限退出。
const SHUTDOWN_GRACE_MS = 5_000;
const SHUTDOWN_HARD_MS = 2_000;
let inflight = 0;
// 运行时状态文件（cpx status 读）：启动时创建，退出时删除
let runState: RunState | null = null;
const activeReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();
// shutdown 宽限期到期时被我们主动取消的上游读取。reader.cancel() 让挂起的
// read() 以 done=true「正常」返回，与上游自然结束无法区分——不登记的话
// 读循环会把半截内容当完整响应 res.end()，客户端收到一个静默截断的 200。
// 取消前先登记，读循环据此改走「上游中断」分支（记录按已收到部分落盘，
// 客户端连接销毁而不是假装正常收尾）。
const shutdownCancelled = new WeakSet<ReadableStreamDefaultReader<Uint8Array>>();
let shuttingDown = false;

function exitWhenDrained(): void {
  if (shuttingDown && inflight === 0) { runState?.remove(); process.exit(0); }
}

function shutdownProxy(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  if (inflight === 0) {
    runState?.remove();
    process.exit(0);
    return;
  }
  console.error(`[cpx] SIGTERM：等待 ${inflight} 个进行中的请求写盘…`);
  setTimeout(() => {
    for (const r of activeReaders) {
      // 先登记再取消：读循环靠这份登记区分「被 shutdown 取消」与「上游自然结束」
      shutdownCancelled.add(r);
      r.cancel().catch(() => { /* 已结束 */ });
    }
  }, SHUTDOWN_GRACE_MS).unref();
  setTimeout(() => { runState?.remove(); process.exit(0); }, SHUTDOWN_GRACE_MS + SHUTDOWN_HARD_MS).unref();
}

const PORT = parseInt(process.env.CONTEXT_PROXY_PORT ?? '0', 10) || 0;
const SESSION_ID = process.env.CONTEXT_PROXY_SESSION_ID ?? '';
const ANTHROPIC_UPSTREAM = process.env.CONTEXT_PROXY_ANTHROPIC_UPSTREAM ?? 'https://api.anthropic.com';
const OPENAI_UPSTREAM = process.env.CONTEXT_PROXY_OPENAI_UPSTREAM ?? 'https://api.openai.com';
const RESPONSES_UPSTREAM = process.env.CONTEXT_PROXY_RESPONSES_UPSTREAM ?? 'https://api.openai.com';
// opencode per-provider upstream map (JSON {providerId: baseURL}), discovered
// from the opencode binary by cpx-cli. Lets the proxy forward /<providerId>/…
// to each provider's REAL upstream (dashscope, bigmodel, …) — fully
// transparent multi-provider routing, no single-upstream limitation.
const PROVIDER_UPSTREAMS: Record<string, string> = (() => {
  try { return JSON.parse(process.env.CONTEXT_PROXY_PROVIDER_UPSTREAMS ?? '{}') as Record<string, string>; }
  catch { return {}; }
})();

const STRIP_REQ_HEADERS = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding',
]);

ensureProxyDir();

// 出口网络策略（proxy → 真实 upstream）：按请求遵循环境代理变量
// （HTTP_PROXY/HTTPS_PROXY/NO_PROXY，ALL_PROXY 作 curl 风格兜底），无配置则
// 直连。EnvHttpProxyAgent 一个机制覆盖全部网络场景：shell 导出的全局梯子、
// 脚本起终端的窗口/项目级梯子（env 继承）、TUN 模式（无 env，OS 透明路由）、
// 以及无代理直连 provider。agent→proxy 的本地跳不在此层——那是 cpx-cli
// 注入子进程的 NO_PROXY 的职责，两跳彻底解耦。
// undici 是 package.json 的显式 npm 依赖（^6.28.1——EnvHttpProxyAgent 需
// undici ≥6），此处经 createRequire 按需加载使用。
const envHttpProxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY
  || process.env.https_proxy || process.env.http_proxy || process.env.all_proxy
  || process.env.NO_PROXY || process.env.no_proxy;
if (envHttpProxy) {
  const { EnvHttpProxyAgent, setGlobalDispatcher } = createRequire(import.meta.url)('undici');
  setGlobalDispatcher(new EnvHttpProxyAgent({
    httpProxy: process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy || undefined,
    httpsProxy: process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy || undefined,
    noProxy: process.env.NO_PROXY || process.env.no_proxy || undefined,
  }));
}

// 原始 wire 落盘（协议观测/排障专用，CONTEXT_PROXY_DUMP_DIR=/path 开启）：
// 每个被代理的调用写一对 <seq>-request.json + <seq>-response.txt。写出前全部
// 过 redactor（url 查询串 / headers / body / 响应体）——排障要的是形状，
// 不是密钥明文（实现与说明见 wire-dump.ts）。与捕获管线（PROXY_DIR）完全
// 分离，不参与任何 emitter 消费。
const wireDump = process.env.CONTEXT_PROXY_DUMP_DIR ? new WireDumper(process.env.CONTEXT_PROXY_DUMP_DIR) : null;

function upstreamBase(protocol: Protocol): string {
  if (protocol === 'anthropic') return ANTHROPIC_UPSTREAM;
  if (protocol === 'responses') return RESPONSES_UPSTREAM;
  return OPENAI_UPSTREAM;
}

// Resolve the real upstream URL for a request. opencode requests carry a
// path prefix injected by cpx (/<providerId>/chat/completions); route those to
// the provider's real upstream (from PROVIDER_UPSTREAMS) with the prefix
// stripped. Everything else (claude, openai/generic profiles, or opencode
// providers not in the map) falls back to the single upstream + sid strip.
function resolveUpstreamUrl(protocol: Protocol, urlPath: string): string {
  if (Object.keys(PROVIDER_UPSTREAMS).length > 0) {
    const m = urlPath.match(/^\/([^/]+)(\/.*)$/);
    if (m && PROVIDER_UPSTREAMS[m[1]]) {
      return PROVIDER_UPSTREAMS[m[1]].replace(/\/$/, '') + m[2];
    }
  }
  // responses 协议：codex 向 base_url 追加 /responses；cpx 注入的 base_url
  // 恒带 /v1 后缀，故请求路径恒为 /v1/responses。转发时剥路径前缀 /v1 →
  // 还原 codex 直连上游时 base + /responses 的字节形态——chatgpt 后端、
  // 官方 OpenAI、自建网关（base 不以 /v1 结尾）三种 base 形态都成立。
  if (protocol === 'responses') {
    const path = stripSessionPrefix(urlPath).replace(/^\/v1\//, '/');
    return RESPONSES_UPSTREAM.replace(/\/$/, '') + path;
  }
  return upstreamBase(protocol) + stripSessionPrefix(urlPath);
}

function buildForwardHeaders(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null) continue;
    if (STRIP_REQ_HEADERS.has(k.toLowerCase())) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleProxy(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): Promise<void> {
  const protocolHint = protocolFromPath(req.url ?? '/');
  const bodyForParsing = requestBodyForCapture(body, protocolHint, req.headers['content-encoding']);
  let parsedBody: unknown = null;
  try {
    parsedBody = bodyForParsing.length > 0 ? JSON.parse(bodyForParsing.toString('utf-8')) : null;
  } catch {
    parsedBody = null;
  }

  const { sid, protocol } = resolveSession(req.url ?? '/', (name) => {
    const v = req.headers[name.toLowerCase()];
    return Array.isArray(v) ? v[0] ?? null : v ?? null;
  }, parsedBody, SESSION_ID || undefined);
  if (!protocol) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unknown protocol path' }));
    return;
  }

  const upstreamUrl = resolveUpstreamUrl(protocol, req.url ?? '');
  const forwardHeaders = buildForwardHeaders(req);
  forwardHeaders['content-type'] = req.headers['content-type'] ?? 'application/json';

  const receivedAt = Date.now();
  // 到达序：emit 顺序的因果基准（在 fetch 之前分配，502/异常路径也能墓碑推进）
  const arrivalSeq = ++arrivalCounter;
  const isSseRequested = parsedBody != null &&
    (parsedBody as { stream?: unknown }).stream === true;
  const dumpId = wireDump?.request({ method: req.method, url: req.url ?? '', headers: { ...req.headers }, body: bodyForParsing.toString('utf-8') }) ?? null;

  inflight++;
  runState?.requestStarted(receivedAt);
  try {
    let upstreamRes: Response;
    try {
      upstreamRes = await fetch(upstreamUrl, {
        method: req.method ?? 'POST',
        headers: forwardHeaders,
        body: body.length > 0 ? new Uint8Array(body) : undefined,
      });
    } catch (err) {
      orderedDispatch.submit(arrivalSeq, null);
      if (!res.destroyed) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream unreachable', detail: String(err) }));
      }
      return;
    }

    const respContentType = upstreamRes.headers.get('content-type') ?? '';
    const isSseResponse = respContentType.includes('text/event-stream');

    for (const [k, v] of upstreamRes.headers) {
      if (k.toLowerCase() === 'content-encoding' || k.toLowerCase() === 'content-length') continue;
      res.setHeader(k, v);
    }

    if (isSseResponse || isSseRequested) {
      await handleStream(req, res, upstreamRes, sid, protocol, parsedBody, receivedAt, arrivalSeq, dumpId, respContentType);
    } else {
      await handleNonStream(res, upstreamRes, sid, protocol, parsedBody, receivedAt, arrivalSeq, dumpId, respContentType);
    }
  } finally {
    inflight--;
    runState?.responseFinished(res.statusCode);
    if (shuttingDown) exitWhenDrained();
  }
}

function stripSessionPrefix(url: string): string {
  const match = url.match(/^\/s\/[^/]+(\/v1\/.*)$/);
  if (match) return match[1];
  if (url.startsWith('/v1/')) return url;
  return url;
}

async function handleStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstreamRes: Response,
  sid: string,
  protocol: Protocol,
  requestBody: unknown,
  receivedAt: number,
  arrivalSeq: number,
  dumpId: string | null,
  respContentType: string
): Promise<void> {
  res.writeHead(upstreamRes.status, { 'content-type': res.getHeader('content-type') ?? 'text/event-stream' });

  const reassembler = createReassembler(protocol);
  const reader = upstreamRes.body?.getReader();
  if (!reader) {
    orderedDispatch.submit(arrivalSeq, null);
    res.end();
    return;
  }

  let dumpedText = '';
  // 上游回 4xx / 5xx 时响应体不是事件流，重组器读不出东西：把响应体留在
  // 这里（有上限），读完后再提取错误原因写进记录。
  let errorBody = '';
  // 客户端感知的响应结束 = 最后一次 res.write（SSE 客户端收到终止事件即
  // 执行工具并发下一请求、不等流关闭——completedAt 含 dump I/O 等尾段
  // 开销，用它当响应结束会与下一轮 receivedAt 倒挂，见 ProxyRecord 注释）
  let lastByteAt: number | null = null;
  // Capture is best-effort: an unexpected event must not interrupt the
  // response delivered to the caller, including later chunks of the stream.
  const captureChunk = (chunk: string) => {
    try {
      reassembler.feed(chunk);
    } catch (e) {
      console.error('[proxy] stream capture failed:', e instanceof Error ? e.message : e);
    }
  };
  // 客户端断开（agent 取消请求 / 退出 / SDK 超时放弃）：取消上游读取。
  // 不再替一个已经离开的客户端把上游读到底——省上游 token，进行中的记录
  // 也立刻按「已收到的部分」落盘（下面照常 submit）。客户端一断就标
  // clientGone：随后 reader.read() 的异常属于我们主动取消，不是上游故障。
  let clientGone = false;
  const onClientClose = () => {
    if (res.writableEnded) return;
    clientGone = true;
    reader.cancel().catch(() => { /* 已结束的上游 */ });
  };
  res.on('close', onClientClose);
  // 上游读取出错（连接重置 / 超时 / 中途断开）与客户端断开必须区分：
  // 前者 agent 必须感知到失败，否则 SDK 的自动重试不触发、输出被静默截断。
  let upstreamFailed = false;
  activeReaders.add(reader);
  try {
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      // 宽限期到期被 shutdown 取消：不能当「上游正常结束」。即便这一次 read
      // 还吐出了一个已缓冲的 chunk，后面的流也已不存在——立即停止转发并
      // 标记失败，让下面的 res.destroy() 分支接管（否则就是一个截断的 200）。
      if (shutdownCancelled.has(reader)) {
        upstreamFailed = true;
        console.error('[proxy] upstream read cancelled by shutdown (partial record persisted, client connection will be reset)');
        break;
      }
      if (done) break;
      if (value) {
        const chunk = decoder.decode(value, { stream: true });
        if (upstreamRes.status >= 400 && errorBody.length < ERROR_BODY_CAP) errorBody += chunk;
        captureChunk(chunk);
        if (!clientGone) res.write(value);
        lastByteAt = Date.now();
        if (dumpId && dumpedText.length < DUMP_BODY_CAP) dumpedText += chunk;
      }
    }
    // flush trailing multibyte bytes；尾段 flush 也并入 errorBody，与重组器
    // 看到的尾段一致（不完整的多字节序列在 flush 时产出替换字符）。
    const tail = decoder.decode();
    if (upstreamRes.status >= 400 && errorBody.length < ERROR_BODY_CAP) errorBody += tail;
    captureChunk(tail);
  } catch (err) {
    if (!clientGone) {
      upstreamFailed = true;
      console.error('[proxy] upstream stream aborted (client connection will be reset):', err instanceof Error ? err.message : err);
    }
  } finally {
    activeReaders.delete(reader);
  }
  if (wireDump && dumpId) wireDump.response(dumpId, upstreamRes.status, respContentType, dumpedText);

  // Persist the record BEFORE res.end() so the client receiving the response
  // (and possibly exiting immediately, causing cpx-cli to SIGTERM this proxy)
  // cannot race the disk write. Order: reassemble → append → then close.
  // emit() 调 appendFileSync 可能抛（ENOSPC/EIO）—— 不能让它阻断 res.end，
  // 否则客户端连接悬挂；也不能让异常冒泡到外层 catch（headers 已发 →
  // writeHead(500) 二次抛 ERR_HTTP_HEADERS_SENT → 进程崩）
  const completedAt = Date.now();
  const reassembled = reassembler.result();
  if (!reassembled.error && upstreamRes.status >= 400) reassembled.error = responseErrorFromBody(upstreamRes.status, errorBody);
  const ttftMs = reassembled.firstTokenAt != null ? reassembled.firstTokenAt - receivedAt : null;
  // submit 在 res.end() 前：到达序缓冲保证后继记录先于此响应结束前不会
  // 落盘（见 ordered-dispatch.ts）。buildRecord 抛错时提交 null 推进序列，
  // 绝不让后续记录滞留内存。emit 自身的落盘错误在 flush 内部兜底。
  try {
    orderedDispatch.submit(arrivalSeq, buildRecord(sid, protocol, requestBody, upstreamRes.status, reassembled, receivedAt, completedAt, req, ttftMs, lastByteAt));
  } catch (e) {
    orderedDispatch.submit(arrivalSeq, null);
    console.error('[proxy] emit failed (capture may be incomplete):', e instanceof Error ? e.message : e);
  }
  if (upstreamFailed) {
    // 响应头早已发出（200 + text/event-stream），改不了状态码；也不能
    // res.end()——那会在客户端看来是一个「正常收尾」的 200，只是内容被
    // 截断。直接销毁连接：客户端收到网络错误（socket hang up / ECONNRESET），
    // SDK 按传输失败走自动重试。
    res.destroy();
    return;
  }
  if (clientGone) return; // 连接已关，无事可做
  res.end();
}

async function handleNonStream(
  res: http.ServerResponse,
  upstreamRes: Response,
  sid: string,
  protocol: Protocol,
  requestBody: unknown,
  receivedAt: number,
  arrivalSeq: number,
  dumpId: string | null,
  respContentType: string
): Promise<void> {
  // 客户端断开后不再替它读完上游（同 handleStream）。注意：body 被下面的
  // getReader() 锁定后，对锁定的流调 body.cancel() 会**同步抛** TypeError
  // （不是返回 rejected Promise，`.catch` 接不住，异常会在 close 监听器里
  // 冒成未捕获异常），所以统一通过 reader.cancel() 取消。
  let text = '';
  const reader = upstreamRes.body?.getReader();
  let clientGone = false;
  if (reader) {
    const onClientClose = () => {
      if (res.writableEnded) return;
      clientGone = true;
      reader.cancel().catch(() => { /* 已结束的上游 */ });
    };
    res.on('close', onClientClose);
    activeReaders.add(reader);
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (shutdownCancelled.has(reader)) throw new Error('upstream read cancelled by shutdown');
        if (done) break;
        if (value) text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch (e) {
      // Body read failed mid-stream（上游连接中断 / body 超时 / 解码错误 / shutdown 取消）：
      // 墓碑推进到达序后照常回错——绝不让单个失败把 dispatcher 卡死在这个
      // seq 上（所有协议共用一个 dispatcher，卡死 = 之后全部记录只进内存缓
      // 冲、永不落盘，捕获侧静默全丢）。master 上此路径是直调 dispatchEmit
      // 只丢自己一条；接线 ordered-dispatch 后必须有这条兜底。
      if (wireDump && dumpId) wireDump.response(dumpId, upstreamRes.status, respContentType, '');
      orderedDispatch.submit(arrivalSeq, null);
      console.error('[proxy] nonstream body read failed (record dropped):', e instanceof Error ? e.message : e);
      if (!res.headersSent && !res.destroyed && !clientGone) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream body read failed' }));
      } else {
        // 头已发出无法改状态码：销毁连接让客户端感知失败（同 handleStream）
        res.destroy();
      }
      return;
    } finally {
      activeReaders.delete(reader);
      res.off('close', onClientClose);
    }
  }
  if (wireDump && dumpId) wireDump.response(dumpId, upstreamRes.status, respContentType, text);

  let reassembled: ReassembledResponse;
  try {
    const json = JSON.parse(text);
    reassembled = protocol === 'anthropic'
      ? reassembleAnthropicJson(json)
      : protocol === 'responses'
        ? reassembleResponsesJson(json)
        : reassembleOpenAIJson(json);
  } catch {
    reassembled = { model: null, stop_reason: null, content: [], usage: null, error: null };
  }
  // 错误体（anthropic / openai / 兼容网关各种写法）在这里提取：上面的重组只认
  // 正常响应的字段，读不到 error.type / error.message
  if (!reassembled.error) reassembled.error = responseErrorFromBody(upstreamRes.status, text);

  // Persist before sending the response to the client (same race fix as handleStream).
  const completedAt = Date.now();
  let rec: ProxyRecord | null = null;
  try {
    rec = buildRecord(sid, protocol, requestBody, upstreamRes.status, reassembled, receivedAt, completedAt, null, null, completedAt);
  } catch { /* abandoned — submit(null) still advances the sequence */ }
  orderedDispatch.submit(arrivalSeq, rec);

  res.writeHead(upstreamRes.status, { 'content-type': upstreamRes.headers.get('content-type') ?? 'application/json' });
  res.end(text);
}

function buildRecord(
  sid: string,
  protocol: Protocol,
  requestBody: unknown,
  status: number,
  reassembled: ReassembledResponse,
  receivedAt: number,
  completedAt: number,
  req: http.IncomingMessage | null,
  ttftMs: number | null,
  lastByteAt: number | null = null
): ProxyRecord {
  const model = (requestBody && typeof requestBody === 'object' && 'model' in requestBody)
    ? String((requestBody as { model: unknown }).model) : null;
  // opencode sends x-session-id (ses_xxx); child sessions (subagents) carry a
  // different value plus x-parent-session-id pointing at the main session —
  // the opencode-emitter uses both for routing.
  const xSessionId = req ? (req.headers['x-session-id'] as string | undefined) ?? null : null;
  const userAgent = req ? (req.headers['user-agent'] as string | undefined) ?? null : null;
  const parentSessionId = req ? (req.headers['x-parent-session-id'] as string | undefined) ?? null : null;
  const claudeAgentId = req ? (req.headers['x-claude-code-agent-id'] as string | undefined) ?? null : null;
  return {
    sid,
    protocol,
    receivedAt,
    completedAt,
    lastByteAt,
    // 响应时长按客户端感知口径（末字节）：completedAt 含 dump I/O 等尾段
    // 开销，用它会把 turn 时长虚高（真机实测 31ms 偏差）
    latencyMs: (lastByteAt ?? completedAt) - receivedAt,
    ttftMs,
    request: {
      path: req?.url ?? '',
      model,
      body: requestBody ?? {},
      claudeAgentId,
    },
    response: {
      status,
      model: reassembled.model,
      stop_reason: reassembled.stop_reason,
      content: reassembled.content,
      usage: reassembled.usage,
      error: reassembled.error,
    },
    xSessionId,
    parentSessionId,
    userAgent,
  };
}

const server = http.createServer(async (req, res) => {
  const url = req.url ?? '/';
  if (req.method === 'GET' && (url === '/healthz' || url === '/')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, port: server.address() }));
    return;
  }
  // 路由门含 /responses 后缀：provider 隧道是路径保真的，根路径 base_url
  // （无 /v1 前缀）的 responses provider 请求形如 /<providerId>/responses，
  // includes('/v1/') 覆盖不到就会 404——注入隧道反而打断用户请求，违背
  // 「降级直连而非坏路由」的自身契约（session-resolver.protocolFromPath
  // 同步识别该形态）。
  if (req.method === 'POST' && (url.includes('/v1/') || url.includes('/chat/completions') || url.includes('/messages') || /\/responses\/?$/.test(url))) {
    try {
      const body = await readBody(req);
      await handleProxy(req, res, body);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'proxy error', detail: String(err) }));
      } else {
        // headers already sent (streaming started) — can't send 500, just end
        res.end();
      }
    }
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : PORT;
  // Create the capture file eagerly: cpx prints its path (and a `tail -f`
  // hint) at startup, and the first wire record may only arrive minutes
  // later — before that the path would not exist, breaking tail -f and
  // confusing manual imports. The emitter's append keeps writing to it.
  if (SESSION_ID) {
    try { fs.closeSync(fs.openSync(sessionFilePath(SESSION_ID), 'a')); } catch { /* best-effort */ }
    try { runState = new RunState(runStatePath(SESSION_ID), { pid: process.pid, port, sid: SESSION_ID }); } catch { /* 状态文件写不出来不影响抓取 */ }
  }
  console.log(`[cpx] listening on http://127.0.0.1:${port}`);
  if (process.send) process.send({ type: 'listening', port });
});

// SIGTERM / SIGINT：进行中的记录落盘后退出（见 shutdownProxy）。SIGKILL
// 无法拦截，不在讨论范围。
process.on('SIGTERM', shutdownProxy);
process.on('SIGINT', shutdownProxy);
