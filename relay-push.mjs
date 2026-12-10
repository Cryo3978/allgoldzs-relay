/**
 * 传送门数据备用通道：在 Cloudflare 以外的地方（GitHub Actions 或本机）去 albionagents.com 取数据，
 * 再送到网站的 /relay/push 存进数据库。用于 Cloudflare 直连对方失败时（例如 upstream 525）。
 *
 * 用法：node relay-push.mjs          只取到了更新时间的（传送门每 15 分钟，地图列表每 6 小时）
 *       node relay-push.mjs --all    全部立即取一次
 * 需要：Node.js 18+；环境变量 REFRESH_KEY（或同目录的 .refresh-key 文件），可选 SITE_URL。
 * 不依赖网站其他代码，可以单独放进 GitHub 仓库运行。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const UPSTREAM = "https://albionagents.com";
const here = dirname(fileURLToPath(import.meta.url));

function config() {
  const site = (process.env.SITE_URL || "https://allgoldzs.pages.dev").replace(/\/+$/, "");
  let key = (process.env.REFRESH_KEY || "").trim();
  const f = join(here, ".refresh-key");
  if (!key && existsSync(f)) key = readFileSync(f, "utf8").trim();
  return { site, key };
}

async function withRetry(fn, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { err = e; await new Promise((r) => setTimeout(r, 3000 * (i + 1))); }
  }
  throw err;
}

/** 取数据并送到网站。only：只处理这些 key；all：不管是否到时间。返回 { key: 结果文字 }，有失败时 failed = true */
export async function pushKeys({ only = null, all = false } = {}) {
  const { site, key } = config();
  if (!key) throw new Error("缺少 REFRESH_KEY");
  const h = { "x-refresh-key": key };
  const info = await withRetry(async () => {
    const r = await fetch(site + "/relay/push", { headers: h });
    if (!r.ok) throw new Error(`site ${r.status}`);
    return r.json();
  });
  let list = all || only ? info.all : info.due;
  if (only) list = list.filter((x) => only.includes(x.key));
  const out = {};
  let failed = false;
  for (const { key: k, path } of list) {
    try {
      const up = await withRetry(async () => {
        const r = await fetch(UPSTREAM + path, { headers: { Accept: "application/json", "User-Agent": "allgoldzs-relay/1.0 (backup, every 15 min)" } });
        if (!r.ok) throw new Error(`upstream ${r.status}`);
        return { body: new Uint8Array(await r.arrayBuffer()), type: r.headers.get("content-type") || "application/json" };
      });
      const r = await fetch(site + "/relay/push?key=" + encodeURIComponent(k), {
        method: "POST", body: up.body, headers: { ...h, "content-type": "application/octet-stream", "x-upstream-type": up.type },
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `site ${r.status}`);
      out[k] = `updated (${j.items ?? "?"} items, ${j.bytes} bytes)`;
    } catch (e) {
      failed = true;
      out[k] = "failed, kept previous data: " + ((e && e.message) || e);
    }
  }
  if (!list.length) out["(none)"] = "all data is up to date";
  return { out, failed };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  pushKeys({ all: process.argv.includes("--all") })
    .then(({ out, failed }) => {
      for (const [k, v] of Object.entries(out)) console.log(`  ${k}: ${v}`);
      process.exit(failed ? 1 : 0);
    })
    .catch((e) => { console.error("  " + ((e && e.message) || e)); process.exit(1); });
}
