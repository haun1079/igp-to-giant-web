// -*- coding: utf-8 -*-
// server.js — igp-to-giant 网页版后端（零依赖，Node 18+）
// 逻辑移植自 igp-to-giant 的 Python 版:
//   iGPSPORT 下载(纯API) + 捷安特上传 + 双重去重(本地state + 服务端all_upload)

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const BASE_DIR = __dirname;
const DOWNLOAD_DIR = path.join(BASE_DIR, "downloads");
const STATE_FILE = path.join(BASE_DIR, "state.json");
const DEFAULT_INCREMENT_DAYS = 30;

fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

// ────────────────────────── 平台客户端 ──────────────────────────

const IGPS_BASE = "https://prod.zh.igpsport.com/service";
const GIANT_BASE = "https://ridelife.giant.com.cn";

class IGPSportClient {
  constructor(username, password) {
    this.username = username;
    this.password = password;
    this.token = null;
  }

  async login() {
    const resp = await fetch(`${IGPS_BASE}/auth/account/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json;charset=UTF-8",
        Accept: "application/json, text/plain, */*",
        Origin: "https://app.igpsport.cn",
        Referer: "https://app.igpsport.cn/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/123.0.0.0",
      },
      body: JSON.stringify({
        username: this.username,
        password: this.password,
        appId: "igpsport-web",
      }),
    });
    const data = await resp.json();
    if (data.code !== 0) throw new Error(`iGPSPORT 登录失败: ${data.message || "未知错误"}`);
    this.token = data.data.access_token;
    return true;
  }

  parseTime(item) {
    const title = String(item.title || "");
    const m = title.match(/_(\d{10})(?:_|$)/);
    if (m) return new Date(parseInt(m[1], 10) * 1000);
    const st = String(item.startTime || "").replace(/\./g, "-");
    if (st) {
      const d = new Date(st + "T00:00:00");
      if (!isNaN(d)) return d;
    }
    return null;
  }

  async getAllActivities(cutoffMs, log) {
    const acts = [];
    let page = 1, totalPages = 1, stoppedEarly = false;
    while (page <= totalPages) {
      const url = `${IGPS_BASE}/web-gateway/web-analyze/activity/queryMyActivity?pageNo=${page}&pageSize=20&reqType=0&sort=1`;
      const resp = await fetch(url, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      const data = await resp.json();
      if (data.code !== 0) throw new Error(`iGPSPORT 获取列表失败: ${data.message}`);
      const rows = (data.data && data.data.rows) || [];
      totalPages = (data.data && data.data.totalPage) || 1;

      let minTs = null;
      for (const item of rows) {
        const t = this.parseTime(item);
        if (t) minTs = minTs === null ? t.getTime() : Math.min(minTs, t.getTime());
        acts.push({
          rideId: String(item.rideId || ""),
          title: String(item.title || ""),
          time: t,
          distance: parseFloat(item.rideDistance || 0),
          duration: parseInt(item.totalMovingTime || 0, 10),
        });
      }
      if (log) log(`[iGP] 第 ${page}/${totalPages} 页: ${rows.length} 条`);

      // 列表按时间倒序, 本页最早记录已早于窗口起点 → 后面的页更旧, 直接止损
      if (cutoffMs && minTs !== null && minTs < cutoffMs) {
        stoppedEarly = true;
        break;
      }
      if (!rows.length) break;
      page += 1;
      await sleep(300);
    }
    if (stoppedEarly && log) log(`[iGP] 窗口外数据不再翻页（省 ${Math.max(totalPages - page, 0)} 页请求）`);
    return acts;
  }

  async downloadFit(rideId, outPath, log) {
    const urlRes = await fetch(`${IGPS_BASE}/web-gateway/web-analyze/activity/getDownloadUrl/${rideId}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    const jd = await urlRes.json();
    if (jd.code !== 0 || !jd.data) throw new Error(`获取下载地址失败: ${jd.message || "地址为空"}`);
    const resp = await fetch(jd.data, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!resp.ok) throw new Error(`下载失败: HTTP ${resp.status}`);
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length <= 0) throw new Error("下载结果为空文件");
    fs.writeFileSync(outPath, buf);
    if (log) log(`[iGP] FIT 下载完成 (${(buf.length / 1024).toFixed(1)} KB)`);
    return buf.length;
  }
}

class GiantClient {
  constructor(username, password) {
    this.username = username;
    this.password = password;
    this.token = null;
  }

  async login() {
    const body = new URLSearchParams({ username: this.username, password: this.password });
    const resp = await fetch(`${GIANT_BASE}/index.php/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: body.toString(),
    });
    const data = await resp.json();
    if (String(data.status) !== "1") throw new Error(`捷安特登录失败: ${JSON.stringify(data).slice(0, 200)}`);
    this.token = data.user_token;
    return true;
  }

  async getAllUploads(log) {
    const body = new URLSearchParams({ token: this.token });
    const resp = await fetch(`${GIANT_BASE}/index.php/api/all_upload`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: body.toString(),
    });
    const data = await resp.json();
    if (String(data.status) !== "1") throw new Error(`获取已上传列表失败: ${JSON.stringify(data).slice(0, 200)}`);
    const map = {};
    for (const item of data.data || []) {
      const name = String(item.file || "");
      if (!name) continue;
      (map[name] = map[name] || []).push(String(item.status || ""));
    }
    if (log) log(`[捷安特] 服务端已有 ${Object.keys(map).length} 个文件记录`);
    return map;
  }

  static recordState(uploads, filename) {
    const statuses = uploads[filename];
    if (!statuses) return "不存在";
    if (statuses.includes("成功")) return "成功";
    if (statuses.some((s) => s === "上传中" || s === "处理中")) return "处理中";
    return "失败";
  }

  async uploadFit(filePath, filename, log) {
    const boundary = "----WebKitFormBoundary" + Date.now().toString(16);
    const fileData = fs.readFileSync(filePath);
    const parts = [];
    const pushStr = (s) => parts.push(Buffer.from(s, "utf-8"));
    pushStr(`--${boundary}\r\nContent-Disposition: form-data; name="token"\r\n\r\n${this.token}\r\n`);
    pushStr(`--${boundary}\r\nContent-Disposition: form-data; name="device"\r\n\r\nbike_computer\r\n`);
    pushStr(`--${boundary}\r\nContent-Disposition: form-data; name="brand"\r\n\r\ngarmin\r\n`);
    pushStr(`--${boundary}\r\nContent-Disposition: form-data; name="files[]"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    parts.push(fileData);
    pushStr(`\r\n--${boundary}--\r\n`);
    const body = Buffer.concat(parts);

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const resp = await fetch(`${GIANT_BASE}/index.php/api/upload_fit`, {
          method: "POST",
          headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
          body,
        });
        const data = await resp.json();
        const ok = String(data.status) === "1" || data.code === 1;
        if (log) log(`[捷安特] 上传 ${filename}: ${data.msg || JSON.stringify(data)} (HTTP ${resp.status})`);
        return ok;
      } catch (e) {
        if (log) log(`[捷安特] 上传异常(第${attempt}/3次) ${filename}: ${e.message}`);
        if (attempt < 3) await sleep(attempt * 1000);
      }
    }
    return false;
  }
}

// ────────────────────────── 工具函数 ──────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fitFilename(rec) {
  // 2026-11-30_173000-123456.fit，与 Python 版命名规则一致
  const d = rec.time;
  if (!d) return `unknown-${rec.rideId}.fit`;
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}` +
    `-${rec.rideId}.fit`
  );
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
  } catch (e) {
    return { uploaded: {} };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf-8");
}

function inWindow(rec, start, end) {
  if (!rec.time) return true;
  return rec.time >= start && rec.time <= end;
}

// ────────────────────────── 同步任务 ──────────────────────────

const jobs = new Map();

async function runJob(job, params) {
  const { log, isPreview } = job;
  const { igpUser, igpPass, giantUser, giantPass, start, end, incremental } = params;

  let startDt, endDt;
  if (start || end) {
    startDt = start ? new Date(start + "T00:00:00") : new Date("2000-01-01T00:00:00");
    endDt = end ? new Date(end + "T23:59:59") : new Date(Date.now() + 86400000);
    log(`同步窗口: ${start || "最早"} ~ ${end || "至今"} (显式指定)`);
  } else if (incremental) {
    startDt = new Date(Date.now() - DEFAULT_INCREMENT_DAYS * 86400000);
    endDt = new Date(Date.now() + 86400000);
    log(`同步窗口: 默认增量 ${DEFAULT_INCREMENT_DAYS} 天`);
  } else {
    throw new Error("首次使用必须指定同步起止日期");
  }

  const state = loadState();
  log(`本地历史已同步 ${Object.keys(state.uploaded).length} 条`);

  // 1. iGP 登录 + 列表（按窗口起点提前止损翻页）
  const igp = new IGPSportClient(igpUser, igpPass);
  log("[iGP] 登录中...");
  await igp.login();
  log("[iGP] 登录成功，拉取活动列表...");
  const acts = await igp.getAllActivities(startDt.getTime(), log);
  log(`[iGP] 共 ${acts.length} 条记录`);
  const inRange = acts.filter((a) => inWindow(a, startDt, endDt));
  log(`窗口内 ${inRange.length} 条`);

  // 2. 本地去重
  let pending = inRange.filter((a) => a.rideId && !state.uploaded[a.rideId]);
  log(`本地未同步 ${pending.length} 条`);

  // 3. 捷安特登录 + 服务端去重
  const giant = new GiantClient(giantUser, giantPass);
  log("[捷安特] 登录中...");
  await giant.login();
  log("[捷安特] 登录成功");
  const uploads = await giant.getAllUploads(log);

  const todo = [];
  let skipOk = 0, skipPending = 0;
  const serverMarked = [];
  for (const rec of pending) {
    const fname = fitFilename(rec);
    const srv = GiantClient.recordState(uploads, fname);
    if (srv === "成功") {
      skipOk += 1;
      serverMarked.push({ rideId: rec.rideId, file: fname, time: rec.time ? rec.time.toLocaleString("zh-CN") : "" });
    } else if (srv === "处理中") {
      skipPending += 1;
    } else {
      todo.push({ rec, fname, srv });
    }
  }
  if (skipOk) log(`服务端去重: 已存在成功 ${skipOk} 条 → 跳过`);
  if (skipPending) log(`服务端去重: 处理中 ${skipPending} 条 → 本次跳过`);
  log(`实际待上传 ${todo.length} 条`);

  job.summary = {
    window: `${start || "最早"} ~ ${end || "至今"}`,
    platformTotal: acts.length,
    inRange: inRange.length,
    localPending: pending.length,
    serverSkip: skipOk,
    processingSkip: skipPending,
    toUpload: todo.length,
    uploaded: 0,
    failed: 0,
    list: todo.map((t) => ({
      file: t.fname,
      distance: (t.rec.distance / 1000).toFixed(1) + " km",
      title: t.rec.title,
      serverState: t.srv,
    })),
    serverMarkedList: serverMarked,
  };

  if (isPreview) {
    log("✅ 预览完成（未下载未上传）");
    job.status = "done";
    return;
  }

  // 4. 同步执行: 服务端已存在的直接标记进 state
  for (const m of serverMarked) {
    state.uploaded[m.rideId] = { file: m.file, time: m.time, synced_at: "服务端已存在(自动标记)", src: "server" };
  }
  if (serverMarked.length) saveState(state);

  // 5. 逐条下载上传
  for (const { rec, fname } of todo) {
    const fpath = path.join(DOWNLOAD_DIR, fname);
    log(`── 处理: ${fname} (${(rec.distance / 1000).toFixed(1)} km)`);
    try {
      if (!fs.existsSync(fpath)) {
        await igp.downloadFit(rec.rideId, fpath, log);
      } else {
        log("[iGP] 本地已有该 FIT，跳过下载");
      }
    } catch (e) {
      log(`❌ 下载失败，跳过: ${e.message}`);
      job.summary.failed += 1;
      continue;
    }
    const ok = await giant.uploadFit(fpath, fname, log);
    if (ok) {
      state.uploaded[rec.rideId] = {
        file: fname,
        time: rec.time ? rec.time.toLocaleString("zh-CN") : "",
        synced_at: new Date().toLocaleString("zh-CN"),
      };
      saveState(state);
      job.summary.uploaded += 1;
    } else {
      job.summary.failed += 1;
      log(`❌ 上传失败: ${fname}`);
    }
    await sleep(1000);
  }

  log(`════ 同步完成: 成功 ${job.summary.uploaded}, 失败 ${job.summary.failed} ════`);
  job.status = "done";
}

function createJob(mode, params) {
  const id = crypto.randomBytes(8).toString("hex");
  const job = {
    id,
    mode,
    isPreview: mode === "preview",
    status: "running",
    lines: [],
    summary: null,
    startedAt: new Date().toLocaleString("zh-CN"),
    log(msg) {
      const line = `${new Date().toLocaleTimeString("zh-CN", { hour12: false })} ${msg}`;
      job.lines.push(line);
      console.log(`[${id}] ${msg}`);
    },
  };
  jobs.set(id, job);
  runJob(job, params).catch((e) => {
    job.log(`❌ 任务出错: ${e.message}`);
    job.status = "error";
    job.error = e.message;
  });
  return job;
}

// ────────────────────────── HTTP 服务 ──────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fs.readFileSync(path.join(BASE_DIR, "index.html")));
    return;
  }

  try {
    if (req.method === "POST" && (url.pathname === "/api/preview" || url.pathname === "/api/sync")) {
      const params = await readBody(req);
      if (!params.igpUser || !params.igpPass) throw new Error("请填写 iGPSPORT 账号密码");
      if (!params.giantUser || !params.giantPass) throw new Error("请填写捷安特账号密码");
      const state = loadState();
      const hasHistory = Object.keys(state.uploaded).length > 0;
      const job = createJob(url.pathname === "/api/preview" ? "preview" : "sync", {
        ...params,
        incremental: hasHistory,
      });
      sendJson(res, 200, { jobId: job.id });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      const mem = process.memoryUsage();
      const fmtMB = (b) => Math.round(b / 1024 / 1024 * 10) / 10;
      let files = 0, diskMB = 0;
      try {
        for (const f of fs.readdirSync(DOWNLOAD_DIR)) {
          const st = fs.statSync(path.join(DOWNLOAD_DIR, f));
          if (st.isFile()) { files += 1; diskMB += st.size; }
        }
      } catch (e) { /* 目录不存在 */ }
      let syncedCount = 0;
      try { syncedCount = Object.keys(loadState().uploaded).length; } catch (e) {}
      sendJson(res, 200, {
        memory: {
          rssMB: fmtMB(mem.rss),          // 进程常驻内存
          heapUsedMB: fmtMB(mem.heapUsed), // JS 堆使用
        },
        uptimeHours: Math.round(process.uptime() / 3600 * 100) / 100,
        nodeVersion: process.version,
        downloads: { files, diskMB: Math.round(diskMB / 1024 / 1024 * 10) / 10 },
        syncedRecords: syncedCount,
        activeJobs: [...jobs.values()].filter((j) => j.status === "running").length,
        totalJobs: jobs.size,
      });
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/job/")) {
      const id = url.pathname.split("/")[3];
      const job = jobs.get(id);
      if (!job) return sendJson(res, 404, { error: "任务不存在" });
      sendJson(res, 200, {
        status: job.status,
        log: job.lines.slice(-400),
        totalLines: job.lines.length,
        summary: job.summary,
        error: job.error || null,
      });
      return;
    }

    sendJson(res, 404, { error: "Not Found" });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`igp-to-giant web listening on 0.0.0.0:${PORT}`);
});
