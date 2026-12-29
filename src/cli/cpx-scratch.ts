// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 会话 scratch 治理（cpx-<pinned>.jsonl 占位 + .sids 运行清单）：
//   · 正常退出与被信号中断走同一条收尾（cpx-cli finalizeSession）：0 字节
//     占位与运行清单在那里清理。信号 handler 曾直接 process.exit 跳过收尾
//     （实测 2026-09-20：~/.context-insight/proxy 积压三个空壳），根因修掉
//     后不再需要独立的「信号路径清理」函数。
//   · sweepLeakedPlaceholders —— 启动期扫除历史积压（SIGKILL 残留等任何
//     收尾都到不了的形态）。纯函数：目录 + 活 pinned sid 集注入，liveness
//     判定（findProxyProcs 的 /proc 扫描）由调用方负责。
// 占位安全判据：0 字节 + 无压缩孪生 + 无伴生 meta（真实会话必有）+ 非活
// 运行。有记录的 pinned 文件是会话本体（无 header 协议的捕获目标），只清
// 清单不动文件。

import fs from 'node:fs';
import path from 'node:path';

/** 扫除泄漏占位：0 字节 cpx-<sid>.jsonl、无压缩孪生、无伴生 meta、非活运行
 *  （livePinned）→ 删占位 + 伴生 .sids 清单。返回扫除数（仅用于日志）。 */
export function sweepLeakedPlaceholders(dir: string, livePinned: Set<string>): number {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let swept = 0;
  for (const name of names) {
    const m = name.match(/^(cpx-[\w.-]+)\.jsonl$/);
    if (!m) continue;
    const stem = m[1];
    const plain = path.join(dir, name);
    try {
      const st = fs.statSync(plain);
      if (st.size !== 0) continue;
      if (fs.existsSync(`${plain}.7z`) || fs.existsSync(`${plain}.gz`)) continue;
      const sid = stem.replace(/^cpx-/, '');
      if (livePinned.has(sid)) continue;
      // 伴生 meta（cpx-<sid>.meta.json，emitter 首次主发射即写）＝真实会话
      // 产物，绝不视为占位
      if (fs.existsSync(path.join(dir, `cpx-${sid}.meta.json`))) continue;
      fs.rmSync(plain);
      const manifest = path.join(dir, `cpx-${sid}.sids`);
      if (fs.existsSync(manifest)) fs.unlinkSync(manifest);
      swept++;
    } catch { /* raced/deleted */ }
  }
  return swept;
}
