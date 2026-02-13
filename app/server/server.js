#!/usr/bin/env node
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');
const https = require('https');
const os = require('os');

// ======================== Configuration ========================
const APP_VERSION = (() => {
    if (process.env.TRIM_APPVER) return process.env.TRIM_APPVER;
    try {
        const manifest = fs.readFileSync(path.join(__dirname, '..', '..', 'manifest'), 'utf-8');
        const match = manifest.match(/^version\s*=\s*(.+)$/m);
        if (match) return match[1].trim();
    } catch (e) {}
    return '1.0.0';
})();
const DATA_DIR = process.env.DATA_DIR || process.env.TRIM_PKGVAR || path.join(__dirname, '..', '..', 'var');
// 监听方式: 优先 Unix socket (FnOS 部署), 回退 TCP 端口 (本地开发)
const SOCKET_PATH = process.env.SOCKET_PATH || path.join(DATA_DIR, 'server.sock');
const LISTEN_MODE = process.env.LISTEN_MODE || 'auto'; // 'socket', 'tcp', 'auto'
const PORT = parseInt(process.env.PORT || process.env.TRIM_SERVICE_PORT || '7500');
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';
const STATIC_DIR = path.join(__dirname, '..', 'www');

// Data paths
const SERVERS_FILE = path.join(DATA_DIR, 'servers.json');
const FRPC_DIR = path.join(DATA_DIR, 'frpc');
const CONF_DIR = path.join(DATA_DIR, 'conf');
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const FRPC_BIN = path.join(FRPC_DIR, 'frpc');

// Ensure directories exist
[DATA_DIR, FRPC_DIR, CONF_DIR, LOGS_DIR].forEach(dir => {
    fs.mkdirSync(dir, { recursive: true });
});

// ======================== Utilities ========================
function uuid() {
    return crypto.randomUUID();
}

function now() {
    return new Date().toISOString();
}

function readJSON(filepath, defaultValue) {
    try {
        return JSON.parse(fs.readFileSync(filepath, 'utf8'));
    } catch {
        return defaultValue;
    }
}

function writeJSON(filepath, data) {
    fs.writeFileSync(filepath, JSON.stringify(data, null, 2), 'utf8');
}

function parseBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            try { resolve(body ? JSON.parse(body) : {}); }
            catch { resolve({}); }
        });
        req.on('error', reject);
    });
}

function parseMultipart(req) {
    return new Promise((resolve, reject) => {
        const contentType = req.headers['content-type'] || '';
        const boundaryMatch = contentType.match(/boundary=(.+?)(?:;|$)/);
        if (!boundaryMatch) return reject(new Error('No boundary'));
        const boundary = boundaryMatch[1].trim();

        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const parts = [];
            const sep = Buffer.from('--' + boundary);
            let pos = 0;

            while (true) {
                const idx = buffer.indexOf(sep, pos);
                if (idx === -1) break;
                if (pos > 0) {
                    const partBuf = buffer.slice(pos, idx);
                    const headerEnd = partBuf.indexOf('\r\n\r\n');
                    if (headerEnd !== -1) {
                        const header = partBuf.slice(0, headerEnd).toString();
                        // remove trailing \r\n
                        let content = partBuf.slice(headerEnd + 4);
                        if (content.length >= 2 && content[content.length - 2] === 13 && content[content.length - 1] === 10) {
                            content = content.slice(0, content.length - 2);
                        }
                        const nameMatch = header.match(/name="([^"]+)"/);
                        const filenameMatch = header.match(/filename="([^"]+)"/);
                        parts.push({
                            name: nameMatch ? nameMatch[1] : '',
                            filename: filenameMatch ? filenameMatch[1] : '',
                            data: content
                        });
                    }
                }
                pos = idx + sep.length;
                // skip \r\n or -- after boundary
                if (buffer[pos] === 13 && buffer[pos + 1] === 10) pos += 2;
                else if (buffer[pos] === 45 && buffer[pos + 1] === 45) break; // end boundary
            }
            resolve(parts);
        });
        req.on('error', reject);
    });
}

function sendJSON(res, data, status = 200) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache'
    });
    res.end(JSON.stringify(data));
}

function sendError(res, message, status = 400) {
    sendJSON(res, { error: message }, status);
}

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
};

// ======================== Config Manager ========================
function getServers() {
    return readJSON(SERVERS_FILE, []);
}

function saveServers(servers) {
    writeJSON(SERVERS_FILE, servers);
}

function getServer(id) {
    return getServers().find(s => s.id === id);
}

function createServer(data) {
    const servers = getServers();
    const server = {
        id: uuid(),
        name: data.name || '未命名服务器',
        serverAddr: data.serverAddr || '',
        serverPort: parseInt(data.serverPort) || 7000,
        authToken: data.authToken || '',
        authMethod: data.authMethod || 'token',
        tlsEnable: !!data.tlsEnable,
        user: data.user || '',
        autoStart: !!data.autoStart,
        proxies: [],
        createdAt: now(),
        updatedAt: now()
    };
    servers.push(server);
    saveServers(servers);
    return server;
}

function updateServer(id, data) {
    const servers = getServers();
    const idx = servers.findIndex(s => s.id === id);
    if (idx === -1) return null;
    const server = servers[idx];
    if (data.name !== undefined) server.name = data.name;
    if (data.serverAddr !== undefined) server.serverAddr = data.serverAddr;
    if (data.serverPort !== undefined) server.serverPort = parseInt(data.serverPort);
    if (data.authToken !== undefined) server.authToken = data.authToken;
    if (data.authMethod !== undefined) server.authMethod = data.authMethod;
    if (data.tlsEnable !== undefined) server.tlsEnable = !!data.tlsEnable;
    if (data.user !== undefined) server.user = data.user;
    if (data.autoStart !== undefined) server.autoStart = !!data.autoStart;
    server.updatedAt = now();
    servers[idx] = server;
    saveServers(servers);
    return server;
}

function deleteServer(id) {
    const servers = getServers();
    const filtered = servers.filter(s => s.id !== id);
    if (filtered.length === servers.length) return false;
    saveServers(filtered);
    try { fs.unlinkSync(path.join(CONF_DIR, `${id}.toml`)); } catch {}
    try { fs.unlinkSync(path.join(LOGS_DIR, `${id}.log`)); } catch {}
    return true;
}

function addProxy(serverId, data) {
    const servers = getServers();
    const server = servers.find(s => s.id === serverId);
    if (!server) return null;
    const proxy = {
        id: uuid(),
        name: data.name || '',
        type: data.type || 'tcp',
        localIP: data.localIP || '127.0.0.1',
        localPort: parseInt(data.localPort) || 0,
        remotePort: data.remotePort ? parseInt(data.remotePort) : undefined,
        customDomains: data.customDomains || [],
        subdomain: data.subdomain || ''
    };
    if (!server.proxies) server.proxies = [];
    server.proxies.push(proxy);
    server.updatedAt = now();
    saveServers(servers);
    return proxy;
}

function updateProxy(serverId, proxyId, data) {
    const servers = getServers();
    const server = servers.find(s => s.id === serverId);
    if (!server) return null;
    const proxy = (server.proxies || []).find(p => p.id === proxyId);
    if (!proxy) return null;
    if (data.name !== undefined) proxy.name = data.name;
    if (data.type !== undefined) proxy.type = data.type;
    if (data.localIP !== undefined) proxy.localIP = data.localIP;
    if (data.localPort !== undefined) proxy.localPort = parseInt(data.localPort);
    if (data.remotePort !== undefined) proxy.remotePort = parseInt(data.remotePort);
    if (data.customDomains !== undefined) proxy.customDomains = data.customDomains;
    if (data.subdomain !== undefined) proxy.subdomain = data.subdomain;
    server.updatedAt = now();
    saveServers(servers);
    return proxy;
}

function deleteProxy(serverId, proxyId) {
    const servers = getServers();
    const server = servers.find(s => s.id === serverId);
    if (!server) return false;
    const len = (server.proxies || []).length;
    server.proxies = (server.proxies || []).filter(p => p.id !== proxyId);
    if (server.proxies.length === len) return false;
    server.updatedAt = now();
    saveServers(servers);
    return true;
}

// Generate TOML config for frpc
function generateToml(server) {
    let toml = '# Auto-generated by FRP客户端管理\n\n';
    toml += `serverAddr = "${server.serverAddr}"\n`;
    toml += `serverPort = ${server.serverPort}\n`;
    if (server.user) {
        toml += `user = "${server.user}"\n`;
    }
    toml += '\n[auth]\n';
    toml += `method = "${server.authMethod || 'token'}"\n`;
    if (server.authToken) {
        toml += `token = "${server.authToken}"\n`;
    }
    if (server.tlsEnable) {
        toml += '\n[transport.tls]\n';
        toml += 'enable = true\n';
    }
    if (server.proxies && server.proxies.length > 0) {
        for (const proxy of server.proxies) {
            toml += '\n[[proxies]]\n';
            toml += `name = "${proxy.name}"\n`;
            toml += `type = "${proxy.type}"\n`;
            toml += `localIP = "${proxy.localIP || '127.0.0.1'}"\n`;
            toml += `localPort = ${proxy.localPort}\n`;
            if ((proxy.type === 'tcp' || proxy.type === 'udp') && proxy.remotePort) {
                toml += `remotePort = ${proxy.remotePort}\n`;
            }
            if ((proxy.type === 'http' || proxy.type === 'https') && proxy.customDomains && proxy.customDomains.length > 0) {
                toml += `customDomains = [${proxy.customDomains.map(d => `"${d}"`).join(', ')}]\n`;
            }
            if ((proxy.type === 'http' || proxy.type === 'https') && proxy.subdomain) {
                toml += `subdomain = "${proxy.subdomain}"\n`;
            }
        }
    }
    return toml;
}

// ======================== Process Manager ========================
const processes = new Map();

function startFrpc(serverId) {
    if (processes.has(serverId) && processes.get(serverId).running) {
        return { error: '服务器已在运行中' };
    }
    const server = getServer(serverId);
    if (!server) return { error: '服务器不存在' };
    if (!fs.existsSync(FRPC_BIN)) {
        return { error: 'frpc 未安装，请先安装 frpc' };
    }
    // Generate config
    const toml = generateToml(server);
    const confFile = path.join(CONF_DIR, `${serverId}.toml`);
    fs.writeFileSync(confFile, toml, 'utf8');

    // Log file
    const logFile = path.join(LOGS_DIR, `${serverId}.log`);
    // Truncate old log on start
    fs.writeFileSync(logFile, `[${now()}] Starting frpc for "${server.name}"...\n`, 'utf8');
    const logStream = fs.createWriteStream(logFile, { flags: 'a' });

    // Start frpc process
    const proc = spawn(FRPC_BIN, ['-c', confFile], {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        env: { ...process.env }
    });

    proc.stdout.pipe(logStream);
    proc.stderr.pipe(logStream);

    const info = {
        process: proc,
        running: true,
        pid: proc.pid,
        logFile,
        logStream
    };
    processes.set(serverId, info);

    proc.on('exit', (code, signal) => {
        info.running = false;
        try {
            const msg = `\n[${now()}] frpc exited with code ${code}, signal ${signal}\n`;
            fs.appendFileSync(logFile, msg);
        } catch {}
        try { logStream.end(); } catch {}
    });

    proc.on('error', (err) => {
        info.running = false;
        try {
            fs.appendFileSync(logFile, `\n[${now()}] Process error: ${err.message}\n`);
        } catch {}
        try { logStream.end(); } catch {}
    });

    return { success: true, pid: proc.pid };
}

function stopFrpc(serverId) {
    const info = processes.get(serverId);
    if (!info || !info.running) {
        return { error: '服务器未运行' };
    }
    try {
        info.process.kill('SIGTERM');
        setTimeout(() => {
            try { if (info.running) info.process.kill('SIGKILL'); } catch {}
        }, 3000);
        info.running = false;
        return { success: true };
    } catch (err) {
        return { error: `停止失败: ${err.message}` };
    }
}

function getServerStatus(serverId) {
    const info = processes.get(serverId);
    return {
        running: info ? info.running : false,
        pid: info && info.running ? info.pid : null
    };
}

function getServerLogs(serverId, lines = 200) {
    const logFile = path.join(LOGS_DIR, `${serverId}.log`);
    try {
        const content = fs.readFileSync(logFile, 'utf8');
        const allLines = content.split('\n');
        return allLines.slice(-lines).join('\n');
    } catch {
        return '';
    }
}

function autoStartServers() {
    const servers = getServers();
    for (const server of servers) {
        if (server.autoStart) {
            console.log(`[AutoStart] Starting server: ${server.name}`);
            const result = startFrpc(server.id);
            if (result.error) {
                console.error(`[AutoStart] Failed: ${server.name} - ${result.error}`);
            } else {
                console.log(`[AutoStart] Started: ${server.name} (PID: ${result.pid})`);
            }
        }
    }
}

function stopAllProcesses() {
    for (const [serverId, info] of processes) {
        if (info.running) {
            try { info.process.kill('SIGTERM'); } catch {}
        }
    }
}

// ======================== Version Manager ========================
function getFrpcVersion() {
    try {
        const output = execSync(`"${FRPC_BIN}" --version`, { encoding: 'utf8', timeout: 5000 });
        return output.trim();
    } catch {
        return null;
    }
}

function isFrpcInstalled() {
    return fs.existsSync(FRPC_BIN);
}

function httpsGet(url, headers = {}, redirectCount = 0) {
    if (redirectCount > 10) {
        return Promise.reject(new Error('重定向次数过多'));
    }
    return new Promise((resolve, reject) => {
        const urlObj = new URL(url);
        const isHttps = urlObj.protocol === 'https:';
        const mod = isHttps ? https : http;
        const options = {
            hostname: urlObj.hostname,
            port: urlObj.port || (isHttps ? 443 : 80),
            path: urlObj.pathname + urlObj.search,
            headers: { 'User-Agent': 'fnos-frpc-manager/1.0', ...headers },
            timeout: 120000 // 120 秒连接+传输超时
        };
        const req = mod.get(options, (res) => {
            // 跟随重定向 (GitHub releases 会 302 到 CDN)
            if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
                const location = res.headers.location;
                if (!location) {
                    reject(new Error(`重定向但未提供 Location 头 (HTTP ${res.statusCode})`));
                    return;
                }
                // 确保是绝对 URL
                const nextUrl = location.startsWith('http') ? location : new URL(location, url).href;
                res.resume(); // 丢弃当前响应 body
                httpsGet(nextUrl, headers, redirectCount + 1).then(resolve).catch(reject);
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`下载失败: HTTP ${res.statusCode} (${url})`));
                return;
            }
            const chunks = [];
            let totalSize = 0;
            res.on('data', c => {
                chunks.push(c);
                totalSize += c.length;
                // 更新下载进度提示
                if (installTask && installTask.status === 'downloading') {
                    const mb = (totalSize / 1024 / 1024).toFixed(1);
                    installTask.message = `正在下载... 已接收 ${mb} MB`;
                }
            });
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
        });
        req.on('error', (err) => {
            reject(new Error(`网络错误: ${err.message} (${urlObj.hostname})`));
        });
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('下载超时（120秒），请检查网络或使用离线安装'));
        });
    });
}

async function fetchLatestVersion() {
    try {
        const data = await httpsGet('https://api.github.com/repos/fatedier/frp/releases/latest');
        const json = JSON.parse(data.toString());
        return json.tag_name ? json.tag_name.replace(/^v/, '') : null;
    } catch {
        return null;
    }
}

// ======================== Async Install Task ========================
// 安装任务状态（异步模式避免 CGI 超时 504）
let installTask = null; // { status: 'downloading'|'extracting'|'done'|'error', message: '', version: '' }

function getInstallStatus() {
    return installTask || { status: 'idle' };
}

function startOnlineInstall(version) {
    if (installTask && (installTask.status === 'downloading' || installTask.status === 'extracting')) {
        return false; // already running
    }
    installTask = { status: 'downloading', message: `正在下载 frpc v${version}...`, version: '' };

    // Run in background (not awaited)
    installFrpcOnline(version)
        .then(() => {
            const ver = getFrpcVersion();
            installTask = { status: 'done', message: '安装成功', version: ver || version };
        })
        .catch(err => {
            installTask = { status: 'error', message: err.message, version: '' };
        });

    return true;
}

function startUploadInstall(fileData, filename) {
    if (installTask && (installTask.status === 'downloading' || installTask.status === 'extracting')) {
        return false;
    }
    installTask = { status: 'extracting', message: `正在安装 ${filename}...`, version: '' };

    installFrpcUpload(fileData, filename)
        .then(() => {
            const ver = getFrpcVersion();
            installTask = { status: 'done', message: '安装成功', version: ver || '' };
        })
        .catch(err => {
            installTask = { status: 'error', message: err.message, version: '' };
        });

    return true;
}

async function installFrpcOnline(version) {
    const arch = os.arch() === 'x64' ? 'amd64' : (os.arch() === 'arm64' ? 'arm64' : os.arch());
    const filename = `frp_${version}_linux_${arch}`;
    const url = `https://github.com/fatedier/frp/releases/download/v${version}/${filename}.tar.gz`;

    console.log(`[Install] Downloading: ${url}`);
    const tmpFile = path.join(DATA_DIR, 'frpc_download.tar.gz');
    let data;
    try {
        data = await httpsGet(url);
    } catch (err) {
        throw new Error(`下载失败: ${err.message}。建议使用离线安装方式（手动下载后上传）`);
    }
    console.log(`[Install] Downloaded ${(data.length / 1024 / 1024).toFixed(1)} MB`);
    fs.writeFileSync(tmpFile, data);

    // 更新状态：下载完成，开始解压
    if (installTask) installTask = { ...installTask, status: 'extracting', message: '下载完成，正在解压安装...' };

    try {
        execSync(`tar xzf "${tmpFile}" -C "${DATA_DIR}"`, { timeout: 60000 });
        const extractDir = path.join(DATA_DIR, filename);
        const srcBin = path.join(extractDir, 'frpc');
        if (fs.existsSync(srcBin)) {
            fs.copyFileSync(srcBin, FRPC_BIN);
            fs.chmodSync(FRPC_BIN, 0o755);
        } else {
            throw new Error('frpc binary not found in archive');
        }
        // Cleanup
        try { fs.unlinkSync(tmpFile); } catch {}
        try { execSync(`rm -rf "${extractDir}"`, { timeout: 10000 }); } catch {}
    } catch (err) {
        try { fs.unlinkSync(tmpFile); } catch {}
        throw err;
    }
}

async function installFrpcUpload(fileData, filename) {
    const tmpFile = path.join(DATA_DIR, 'upload_' + filename);
    fs.writeFileSync(tmpFile, fileData);

    try {
        if (filename.endsWith('.tar.gz') || filename.endsWith('.tgz')) {
            execSync(`tar xzf "${tmpFile}" -C "${DATA_DIR}"`, { timeout: 60000 });
        } else if (filename.endsWith('.tar')) {
            execSync(`tar xf "${tmpFile}" -C "${DATA_DIR}"`, { timeout: 60000 });
        } else if (filename.endsWith('.zip')) {
            execSync(`unzip -o "${tmpFile}" -d "${DATA_DIR}"`, { timeout: 60000 });
        } else {
            // Assume it's the binary itself
            fs.copyFileSync(tmpFile, FRPC_BIN);
            fs.chmodSync(FRPC_BIN, 0o755);
            fs.unlinkSync(tmpFile);
            return;
        }

        // Find frpc binary in extracted content
        let found = false;
        const entries = fs.readdirSync(DATA_DIR);
        for (const entry of entries) {
            if (!entry.startsWith('frp_') && !entry.startsWith('frp-')) continue;
            const entryPath = path.join(DATA_DIR, entry);
            try {
                if (!fs.statSync(entryPath).isDirectory()) continue;
            } catch { continue; }
            const binPath = path.join(entryPath, 'frpc');
            if (fs.existsSync(binPath)) {
                fs.copyFileSync(binPath, FRPC_BIN);
                fs.chmodSync(FRPC_BIN, 0o755);
                try { execSync(`rm -rf "${entryPath}"`, { timeout: 10000 }); } catch {}
                found = true;
                break;
            }
        }
        if (!found) {
            throw new Error('frpc binary not found in uploaded archive');
        }
    } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
    }
}

// ======================== HTTP Router ========================
function matchRoute(pattern, pathname) {
    const patternParts = pattern.split('/');
    const pathParts = pathname.split('/');
    if (patternParts.length !== pathParts.length) return null;
    const params = {};
    for (let i = 0; i < patternParts.length; i++) {
        if (patternParts[i].startsWith(':')) {
            params[patternParts[i].slice(1)] = decodeURIComponent(pathParts[i]);
        } else if (patternParts[i] !== pathParts[i]) {
            return null;
        }
    }
    return params;
}

// ======================== Request Handler ========================
async function handleRequest(req, res) {
    const urlParts = req.url.split('?');
    const pathname = urlParts[0];
    const method = req.method;

    // CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Auth-Token');

    if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    // API routes
    if (pathname.startsWith('/api/')) {
        try {
            await handleAPI(req, res, method, pathname);
        } catch (err) {
            console.error('API error:', err);
            sendError(res, 'Internal server error', 500);
        }
        return;
    }

    // Static file serving
    let filePath = pathname === '/' ? '/index.html' : pathname;
    filePath = path.join(STATIC_DIR, filePath);

    // Security: prevent directory traversal
    const realStatic = fs.realpathSync(STATIC_DIR);
    let realFile;
    try {
        realFile = fs.realpathSync(filePath);
    } catch {
        sendError(res, 'Not Found', 404);
        return;
    }
    if (!realFile.startsWith(realStatic)) {
        sendError(res, 'Forbidden', 403);
        return;
    }

    try {
        const stat = fs.statSync(filePath);
        if (stat.isFile()) {
            const ext = path.extname(filePath);
            const mime = MIME_TYPES[ext] || 'application/octet-stream';
            res.writeHead(200, { 'Content-Type': mime });
            fs.createReadStream(filePath).pipe(res);
        } else {
            sendError(res, 'Not Found', 404);
        }
    } catch {
        sendError(res, 'Not Found', 404);
    }
}

async function handleAPI(req, res, method, pathname) {
    // ---- App status (version info) ----
    if (pathname === '/api/status' && method === 'GET') {
        return sendJSON(res, {
            frpcInstalled: isFrpcInstalled(),
            version: APP_VERSION
        });
    }

    let params;

    // ---- Servers ----
    if (pathname === '/api/servers' && method === 'GET') {
        const servers = getServers();
        const result = servers.map(s => ({
            ...s,
            ...getServerStatus(s.id)
        }));
        return sendJSON(res, result);
    }

    if (pathname === '/api/servers' && method === 'POST') {
        const body = await parseBody(req);
        const server = createServer(body);
        return sendJSON(res, server, 201);
    }

    if ((params = matchRoute('/api/servers/:id', pathname)) && method === 'PUT') {
        const body = await parseBody(req);
        const server = updateServer(params.id, body);
        if (!server) return sendError(res, '服务器不存在', 404);
        return sendJSON(res, server);
    }

    if ((params = matchRoute('/api/servers/:id', pathname)) && method === 'DELETE') {
        const status = getServerStatus(params.id);
        if (status.running) stopFrpc(params.id);
        if (!deleteServer(params.id)) return sendError(res, '服务器不存在', 404);
        return sendJSON(res, { success: true });
    }

    // ---- Proxies ----
    if ((params = matchRoute('/api/servers/:id/proxies', pathname)) && method === 'GET') {
        const server = getServer(params.id);
        if (!server) return sendError(res, '服务器不存在', 404);
        return sendJSON(res, server.proxies || []);
    }

    if ((params = matchRoute('/api/servers/:id/proxies', pathname)) && method === 'POST') {
        const body = await parseBody(req);
        const proxy = addProxy(params.id, body);
        if (!proxy) return sendError(res, '服务器不存在', 404);
        return sendJSON(res, proxy, 201);
    }

    if ((params = matchRoute('/api/servers/:id/proxies/:pid', pathname)) && method === 'PUT') {
        const body = await parseBody(req);
        const proxy = updateProxy(params.id, params.pid, body);
        if (!proxy) return sendError(res, '代理规则不存在', 404);
        return sendJSON(res, proxy);
    }

    if ((params = matchRoute('/api/servers/:id/proxies/:pid', pathname)) && method === 'DELETE') {
        if (!deleteProxy(params.id, params.pid)) return sendError(res, '代理规则不存在', 404);
        return sendJSON(res, { success: true });
    }

    // ---- Process control ----
    if ((params = matchRoute('/api/servers/:id/start', pathname)) && method === 'POST') {
        const result = startFrpc(params.id);
        if (result.error) return sendError(res, result.error);
        return sendJSON(res, result);
    }

    if ((params = matchRoute('/api/servers/:id/stop', pathname)) && method === 'POST') {
        const result = stopFrpc(params.id);
        if (result.error) return sendError(res, result.error);
        return sendJSON(res, result);
    }

    if ((params = matchRoute('/api/servers/:id/restart', pathname)) && method === 'POST') {
        const stopResult = stopFrpc(params.id);
        // 等待一小段时间让进程完全退出
        await new Promise(r => setTimeout(r, 500));
        const startResult = startFrpc(params.id);
        if (startResult.error) return sendError(res, startResult.error);
        return sendJSON(res, startResult);
    }

    if ((params = matchRoute('/api/servers/:id/status', pathname)) && method === 'GET') {
        return sendJSON(res, getServerStatus(params.id));
    }

    if ((params = matchRoute('/api/servers/:id/logs', pathname)) && method === 'GET') {
        const logs = getServerLogs(params.id);
        return sendJSON(res, { logs });
    }

    // ---- frpc management ----
    if (pathname === '/api/frpc/uninstall' && method === 'POST') {
        // 先停止所有正在运行的 frpc 进程
        const servers = getServers();
        for (const s of servers) {
            const status = getServerStatus(s.id);
            if (status.running) stopFrpc(s.id);
        }
        // 删除 frpc 二进制文件
        try {
            if (fs.existsSync(FRPC_BIN)) {
                fs.unlinkSync(FRPC_BIN);
            }
            // 也清理 Windows 上可能的 .exe 版本
            const frpcExe = FRPC_BIN + '.exe';
            if (fs.existsSync(frpcExe)) {
                fs.unlinkSync(frpcExe);
            }
            return sendJSON(res, { success: true, message: 'frpc 已卸载' });
        } catch (err) {
            return sendError(res, `卸载失败: ${err.message}`);
        }
    }

    if (pathname === '/api/frpc/version' && method === 'GET') {
        return sendJSON(res, {
            installed: isFrpcInstalled(),
            version: getFrpcVersion()
        });
    }

    if (pathname === '/api/frpc/latest' && method === 'GET') {
        const version = await fetchLatestVersion();
        return sendJSON(res, { version });
    }

    // 异步安装 —— 立即返回，后台执行，前端轮询 /api/frpc/install-status
    if (pathname === '/api/frpc/install' && method === 'POST') {
        const body = await parseBody(req);
        if (!body.version) return sendError(res, '请指定版本号');
        if (!startOnlineInstall(body.version)) {
            return sendError(res, '已有安装任务正在进行中，请等待完成');
        }
        return sendJSON(res, { started: true, message: `开始下载 frpc v${body.version}` });
    }

    // 查询安装进度
    if (pathname === '/api/frpc/install-status' && method === 'GET') {
        return sendJSON(res, getInstallStatus());
    }

    // 异步上传安装 —— 立即返回
    if (pathname === '/api/frpc/upload' && method === 'POST') {
        try {
            const parts = await parseMultipart(req);
            const filePart = parts.find(p => p.name === 'file');
            if (!filePart || !filePart.filename) return sendError(res, '请选择文件');
            if (!startUploadInstall(filePart.data, filePart.filename)) {
                return sendError(res, '已有安装任务正在进行中，请等待完成');
            }
            return sendJSON(res, { started: true, message: `开始安装 ${filePart.filename}` });
        } catch (err) {
            return sendError(res, `上传失败: ${err.message}`);
        }
    }

    return sendError(res, 'Not Found', 404);
}

// ======================== Start Server ========================
const server = http.createServer(handleRequest);
function startServer() {
    const useSocket = LISTEN_MODE === 'socket' || (LISTEN_MODE === 'auto' && process.platform === 'linux');

    if (useSocket) {
        // 清理可能残留的旧 socket 文件
        try { fs.unlinkSync(SOCKET_PATH); } catch (e) {}

        server.listen(SOCKET_PATH, () => {
            // 确保 CGI 脚本可读写 socket
            try { fs.chmodSync(SOCKET_PATH, 0o666); } catch (e) {}
            console.log(`========================================`);
            console.log(`  FRP客户端管理 v${APP_VERSION}`);
            console.log(`  Socket: ${SOCKET_PATH}`);
            console.log(`  Data: ${DATA_DIR}`);
            console.log(`  Static: ${STATIC_DIR}`);
            console.log(`========================================`);
            setTimeout(autoStartServers, 1000);
        });
    } else {
        server.listen(PORT, BIND_HOST, () => {
            console.log(`========================================`);
            console.log(`  FRP客户端管理 v${APP_VERSION}`);
            console.log(`  Running on http://${BIND_HOST}:${PORT}`);
            console.log(`  Data: ${DATA_DIR}`);
            console.log(`  Static: ${STATIC_DIR}`);
            console.log(`========================================`);
            setTimeout(autoStartServers, 1000);
        });
    }
}

startServer();

// Graceful shutdown
function shutdown() {
    console.log('\nShutting down...');
    stopAllProcesses();
    server.close(() => {
        // 清理 socket 文件
        try { fs.unlinkSync(SOCKET_PATH); } catch (e) {}
        console.log('Server closed.');
        process.exit(0);
    });
    setTimeout(() => {
        try { fs.unlinkSync(SOCKET_PATH); } catch (e) {}
        process.exit(0);
    }, 5000);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
