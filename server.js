// 观音寺 · 多人联机服务器
// 不需要登录、不需要安装任何依赖：装好 Node.js 后运行 `node server.js`
// 同时提供游戏网页（index.html）和实时联机（WebSocket，路径 /ws）。
// 环境变量：PORT 端口（默认 8080）；DATA_DIR 数据目录（默认和本文件同一个文件夹）

"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const PORT = +process.env.PORT || 8080;
const ROOT = __dirname;
// 数据目录：聊天记录和账号存这里。谷歌云 Cloud Run 上要挂一个 Cloud Storage 存储桶到 DATA_DIR，否则重启会丢
const DATA_DIR = process.env.DATA_DIR || ROOT;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
const CHAT_FILE = path.join(DATA_DIR, "chat.json");
const MAX_MSG = 8 * 1024;          // 单条消息上限
const MAX_CLIENTS = 300;

// ---------- 聊天记录（存在 chat.json，重启不丢） ----------
let chat = [];
try { chat = JSON.parse(fs.readFileSync(CHAT_FILE, "utf8")).slice(-200); } catch (e) { chat = []; }
let saveTimer = null;
function saveChat() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(CHAT_FILE, JSON.stringify(chat.slice(-200)), () => {});
  }, 1000);
}
// ---------- 账号：用户名 + 密码（存在 users.json，密码加盐 scrypt 哈希，不存明文） ----------
const USERS_FILE = path.join(DATA_DIR, "users.json");
let users = {};
try { users = JSON.parse(fs.readFileSync(USERS_FILE, "utf8")) || {}; } catch (e) { users = {}; }
let usersTimer = null;
function saveUsers() {
  clearTimeout(usersTimer);
  usersTimer = setTimeout(() => {
    fs.writeFile(USERS_FILE + ".tmp", JSON.stringify(users), err => {
      if (!err) fs.rename(USERS_FILE + ".tmp", USERS_FILE, () => {});
    });
  }, 500);
}
const USER_RE = /^[\p{L}\p{N}_]{2,12}$/u;
function hashPass(p, salt) { return crypto.scryptSync(String(p), salt, 32).toString("hex"); }
function newToken(u) {
  const tk = crypto.randomBytes(24).toString("hex");
  const rec = users[u];
  rec.tokens = (rec.tokens || []).concat(tk).slice(-5);   // 每个账号最多记住 5 台设备
  saveUsers();
  return tk;
}
function findToken(tk) {
  if (typeof tk !== "string" || tk.length !== 48) return null;
  for (const u of Object.keys(users)) if ((users[u].tokens || []).includes(tk)) return u;
  return null;
}
function authOk(sock, c, u, tk) {
  c.user = u;
  c.presence.n = u;
  send(sock, { t: "auth", ok: true, u, token: tk, data: users[u].data || null });
}

const clean = v => String(v == null ? "" : v)
  .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠-⁤﻿]/g, "").trim();

// ---------- 网页 ----------
const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/" || url === "/index.html") {
    fs.readFile(path.join(ROOT, "index.html"), (err, buf) => {
      if (err) { res.writeHead(500); res.end("index.html not found"); return; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(buf);
    });
  } else if (url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, online: clients.size }));
  } else {
    res.writeHead(404); res.end("not found");
  }
});

// ---------- 极简 WebSocket ----------
const clients = new Map();   // socket -> { peer, presence, buf, alive }
let seq = 0;

function frame(str) {
  const data = Buffer.from(str, "utf8");
  const len = data.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x81;
  return Buffer.concat([head, data]);
}
function sendRaw(sock, str) { try { sock.write(frame(str)); } catch (e) {} }
function send(sock, obj) { sendRaw(sock, JSON.stringify(obj)); }
function broadcast(obj, except) {
  const str = JSON.stringify(obj);
  const fr = frame(str);
  clients.forEach((c, s) => { if (s !== except) { try { s.write(fr); } catch (e) {} } });
}

server.on("upgrade", (req, sock) => {
  if (req.url.split("?")[0] !== "/ws" || clients.size >= MAX_CLIENTS) { sock.destroy(); return; }
  const key = req.headers["sec-websocket-key"];
  if (!key) { sock.destroy(); return; }
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  sock.setNoDelay(true);
  const c = { peer: "p" + (++seq).toString(36) + crypto.randomBytes(3).toString("hex"), presence: {}, buf: Buffer.alloc(0), alive: true, lastSay: 0 };
  clients.set(sock, c);

  // 欢迎包：你的编号 + 在场的人 + 最近聊天
  const peers = [];
  clients.forEach((o, s) => { if (s !== sock) peers.push({ peer: o.peer, presence: o.presence }); });
  send(sock, { t: "welcome", peer: c.peer, peers, chat: chat.slice(-60) });
  broadcast({ t: "join", peer: c.peer }, sock);

  sock.on("data", chunk => {
    c.buf = Buffer.concat([c.buf, chunk]);
    while (c.buf.length >= 2) {
      const b0 = c.buf[0], b1 = c.buf[1];
      const op = b0 & 0x0f, masked = b1 & 0x80;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (c.buf.length < 4) return; len = c.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (c.buf.length < 10) return; len = Number(c.buf.readBigUInt64BE(2)); off = 10; }
      if (len > MAX_MSG) { sock.destroy(); return; }
      const total = off + (masked ? 4 : 0) + len;
      if (c.buf.length < total) return;
      let payload = c.buf.slice(off + (masked ? 4 : 0), total);
      if (masked) {
        const mask = c.buf.slice(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      c.buf = c.buf.slice(total);
      if (op === 0x8) { sock.end(); return; }
      if (op === 0x9) { try { sock.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); } catch (e) {} continue; }
      if (op === 0xa) { c.alive = true; continue; }
      if (op !== 0x1) continue;
      let msg;
      try { msg = JSON.parse(payload.toString("utf8")); } catch (e) { continue; }
      onMessage(sock, c, msg);
    }
  });
  const bye = () => {
    if (!clients.has(sock)) return;
    clients.delete(sock);
    broadcast({ t: "left", peer: c.peer });
  };
  sock.on("close", bye);
  sock.on("end", bye);
  sock.on("error", bye);
});

function onMessage(sock, c, msg) {
  c.alive = true;
  if (!msg || typeof msg !== "object") return;
  // ----- 注册 / 登录 / 自动登录 / 存档 / 退出 -----
  if (msg.t === "register" || msg.t === "login") {
    const now = Date.now();
    c.tries = (c.tries || []).filter(t => now - t < 60000);
    if (c.tries.length >= 8) { send(sock, { t: "auth", ok: false, err: "试太多次了，歇一分钟再来" }); return; }
    c.tries.push(now);
    const u = clean(msg.u), p = String(msg.p == null ? "" : msg.p);
    if (!USER_RE.test(u)) { send(sock, { t: "auth", ok: false, err: "用户名要 2–12 个字，只能用中文、字母、数字或下划线" }); return; }
    if (p.length < 4 || p.length > 32) { send(sock, { t: "auth", ok: false, err: "密码要 4–32 位" }); return; }
    const key = u.toLowerCase();
    const exist = Object.keys(users).find(k => k.toLowerCase() === key);
    if (msg.t === "register") {
      if (exist) { send(sock, { t: "auth", ok: false, err: "这个用户名已经有人用了，换一个吧" }); return; }
      const salt = crypto.randomBytes(16).toString("hex");
      users[u] = { salt, hash: hashPass(p, salt), created: now, data: null, tokens: [] };
      saveUsers();
      authOk(sock, c, u, newToken(u));
    } else {
      const rec = exist && users[exist];
      const ok = rec && crypto.timingSafeEqual(Buffer.from(hashPass(p, rec.salt), "hex"), Buffer.from(rec.hash, "hex"));
      if (!ok) { send(sock, { t: "auth", ok: false, err: "用户名或密码不对" }); return; }
      authOk(sock, c, exist, newToken(exist));
    }
    return;
  }
  if (msg.t === "resume") {
    const u = findToken(msg.token);
    if (u) authOk(sock, c, u, msg.token);
    else send(sock, { t: "auth", ok: false, err: "", expired: true });
    return;
  }
  if (msg.t === "save") {
    if (!c.user || !users[c.user] || !msg.data || typeof msg.data !== "object") return;
    if (JSON.stringify(msg.data).length > 4096) return;
    users[c.user].data = msg.data;
    saveUsers();
    return;
  }
  if (msg.t === "logout") {
    if (c.user && users[c.user] && typeof msg.token === "string") {
      users[c.user].tokens = (users[c.user].tokens || []).filter(t => t !== msg.token);
      saveUsers();
    }
    c.user = null;
    return;
  }
  // 点对点小消息（摆摊买卖）：只转给指定的那只猫，限长限频
  if (msg.t === "dm" && typeof msg.to === "string" && msg.d && typeof msg.d === "object") {
    const now = Date.now();
    c.dmT = (c.dmT || []).filter(t => now - t < 10000);
    if (c.dmT.length >= 30) return;
    c.dmT.push(now);
    if (JSON.stringify(msg.d).length > 512) return;
    clients.forEach((o, s) => { if (o.peer === msg.to && s !== sock) send(s, { t: "dm", from: c.peer, d: msg.d }); });
    return;
  }
  if (msg.t === "pres" && msg.patch && typeof msg.patch === "object") {
    // 合并 presence（顶层字段覆盖，null 删除）
    for (const k of Object.keys(msg.patch).slice(0, 16)) {
      if (msg.patch[k] === null) delete c.presence[k];
      else c.presence[k] = msg.patch[k];
    }
    if (JSON.stringify(c.presence).length > 4096) { c.presence = {}; return; }
    // 登录用户的名字以账号为准；游客用了已注册的名字时自动加「（游客）」，防止冒充
    if (c.user) { c.presence.n = c.user; c.presence.reg = 1; }
    else {
      delete c.presence.reg;
      const n = clean(c.presence.n).slice(0, 12);
      if (n && Object.keys(users).some(k => k.toLowerCase() === n.toLowerCase())) c.presence.n = n.slice(0, 8) + "（游客）";
    }
    // 聊天：presence 里的 say 字段，同时写进聊天记录
    const say = msg.patch.say;
    if (say && typeof say === "object" && +say.at > c.lastSay) {
      const now = Date.now();
      if (now - c.lastSay < 800) return;           // 简单防刷屏
      c.lastSay = now;
      const text = clean(say.t).slice(0, 60);
      if (text) {
        chat.push({ key: c.peer + "|" + (+say.at), nick: clean(c.presence.n).slice(0, 12), text, at: +say.at });
        if (chat.length > 400) chat = chat.slice(-200);
        saveChat();
      }
    }
    broadcast({ t: "pres", peer: c.peer, presence: c.presence }, sock);
  }
}

// 心跳：30 秒没动静的连接清掉
setInterval(() => {
  clients.forEach((c, s) => {
    if (!c.alive) { s.destroy(); return; }
    c.alive = false;
    try { s.write(Buffer.from([0x89, 0])); } catch (e) {}
  });
}, 30000);

server.listen(PORT, () => {
  console.log("观音寺联机服务器已启动");
  console.log("  本机打开:   http://localhost:" + PORT);
  Object.values(os.networkInterfaces()).flat().forEach(n => {
    if (n && n.family === "IPv4" && !n.internal) console.log("  局域网打开: http://" + n.address + ":" + PORT);
  });
  console.log("  大屏模式:   在地址后面加 #screen");
});
