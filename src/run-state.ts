// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 代理的运行时状态文件。
//
// 抓取记录在每个响应结束时才写进 .jsonl，一个长时间的响应进行期间文件大小
// 不变，光看文件回答不了「现在是不是正在抓」。代理把几个计数写进一个很小的
// JSON 文件（会话文件旁边的 <会话>.state.json），每开始、结束一个请求各更新
// 一次，退出时删除。`cpx status` 读它来显示「进行中的请求」和「已完成的请求」。
//
// 文件里的 pid 可以用来判断它是否还有效：代理被 SIGKILL 时来不及删除，
// 状态会留在盘上，读取方发现 pid 已经不存活就当它不存在。

import fs from 'node:fs';
import path from 'node:path';
import { sessionFilePath } from './writer.ts';

export const RUN_STATE_SCHEMA = 'cpx-run-state';

export interface RunStateFile {
  schema: typeof RUN_STATE_SCHEMA;
  pid: number;
  port: number | null;
  /** 代理启动时 cpx 指定的会话 id */
  sid: string;
  startedAt: number;
  /** 正在处理、还没写进抓取文件的请求数 */
  inflight: number;
  /** 启动以来处理完的请求数 */
  requests: number;
  lastRequestAt: number | null;
  lastResponseAt: number | null;
  /** 最近一个完成请求的上游状态码 */
  lastStatus: number | null;
}

export function runStatePath(sid: string): string {
  const capture = sessionFilePath(sid);
  return path.join(path.dirname(capture), `${path.basename(capture, '.jsonl')}.state.json`);
}

export class RunState {
  private data: RunStateFile;

  constructor(private file: string, init: { pid: number; port: number | null; sid: string }) {
    this.data = {
      schema: RUN_STATE_SCHEMA, ...init, startedAt: Date.now(),
      inflight: 0, requests: 0, lastRequestAt: null, lastResponseAt: null, lastStatus: null,
    };
    this.write();
  }

  requestStarted(at = Date.now()): void {
    this.data.inflight += 1;
    this.data.requests += 1;
    this.data.lastRequestAt = at;
    this.write();
  }

  responseFinished(status: number, at = Date.now()): void {
    this.data.inflight = Math.max(0, this.data.inflight - 1);
    this.data.lastResponseAt = at;
    this.data.lastStatus = status;
    this.write();
  }

  remove(): void {
    try { fs.rmSync(this.file, { force: true }); } catch { /* 已经不在了 */ }
  }

  /** 先写临时文件再改名，读取方不会读到写了一半的内容。写失败不影响转发。 */
  private write(): void {
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[cpx] 运行状态文件写入失败（不影响抓取）:', err instanceof Error ? err.message : err);
    }
  }
}

/** 读某个会话的状态文件。文件不存在、内容不对或者里面的进程已经不存活时返回 null。 */
export function readRunState(sid: string, alive: (pid: number) => boolean): RunStateFile | null {
  let raw: string;
  try { raw = fs.readFileSync(runStatePath(sid), 'utf-8'); } catch { return null; }
  try {
    const d = JSON.parse(raw) as RunStateFile;
    if (d.schema !== RUN_STATE_SCHEMA || typeof d.pid !== 'number' || !Number.isFinite(d.inflight) || !Number.isFinite(d.requests)) return null;
    return alive(d.pid) ? d : null;
  } catch { return null; }
}
