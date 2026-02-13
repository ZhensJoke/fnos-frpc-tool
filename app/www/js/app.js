'use strict';

// ======================== State ========================
let servers = [];
let selectedServerId = null;
let editingServerId = null;
let editingProxyId = null;
let frpcInstalled = false;
let statusInterval = null;
let logInterval = null;

// ======================== API Helper ========================
// 自适应 API 基础路径：通过 CGI 加载时使用 CGI 相对路径，直连时使用绝对路径
const API_BASE = (() => {
    const p = window.location.pathname;
    const idx = p.indexOf('index.cgi');
    if (idx !== -1) {
        // CGI 模式: /cgi/ThirdParty/.../index.cgi/api
        return p.substring(0, idx + 'index.cgi'.length) + '/api';
    }
    // 直连模式
    return '/api';
})();

async function api(method, path, body) {
    const headers = {};
    const opts = { method, headers };
    if (body && !(body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    } else if (body instanceof FormData) {
        opts.body = body;
    }
    const res = await fetch(API_BASE + path, opts);
    const data = await res.json();
    if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
}

// ======================== Init ========================
async function init() {
    initTheme();
    try {
        const status = await api('GET', '/status');
        if (status.version) {
            const versionEl = document.getElementById('app-version');
            if (versionEl) versionEl.textContent = 'v' + status.version;
        }
        enterApp();
    } catch (err) {
        // 服务未启动时也直接显示主界面，方便查看
        document.getElementById('page-app').style.display = '';
        toast('连接服务器失败: ' + err.message, 'error');
    }
}

async function enterApp() {
    document.getElementById('page-app').style.display = '';
    await loadServers();
    await checkFrpcVersion();
    // Auto-refresh status every 10s
    clearInterval(statusInterval);
    statusInterval = setInterval(refreshServerStatuses, 10000);
    // If frpc is not installed, prompt user to install
    if (!frpcInstalled) {
        toast('frpc 尚未安装，请先安装 frpc 客户端', 'warning');
        setTimeout(() => showVersionModal(), 500);
    }
}

// ======================== Servers ========================
async function loadServers() {
    try {
        servers = await api('GET', '/servers');
        renderServerList();
        if (selectedServerId) {
            const still = servers.find(s => s.id === selectedServerId);
            if (still) selectServer(selectedServerId);
            else clearSelection();
        }
    } catch (err) {
        toast('加载服务器列表失败: ' + err.message, 'error');
    }
}

function renderServerList() {
    const list = document.getElementById('server-list');
    if (servers.length === 0) {
        list.innerHTML = `
            <div class="empty-state" style="padding:40px 0">
                <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" stroke-width="1"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><path d="M8 21h8M12 17v4"/></svg>
                <p>暂无服务器</p>
                <p class="text-muted">点击上方"添加"按钮创建</p>
            </div>`;
        return;
    }
    list.innerHTML = servers.map(s => `
        <div class="server-item ${s.id === selectedServerId ? 'active' : ''}"
             onclick="selectServer('${s.id}')" data-id="${s.id}">
            <span class="status-dot ${s.running ? 'running' : ''}"></span>
            <div class="server-info">
                <div class="server-name">${escapeHtml(s.name)}</div>
                <div class="server-addr">${escapeHtml(s.serverAddr)}:${s.serverPort}</div>
            </div>
            <div class="server-actions">
                <button class="btn-action danger" onclick="event.stopPropagation();confirmDeleteServer('${s.id}')" title="删除">
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                </button>
            </div>
        </div>`).join('');
}

function selectServer(id) {
    selectedServerId = id;
    renderServerList();
    const server = servers.find(s => s.id === id);
    if (!server) return;

    document.getElementById('content-empty').style.display = 'none';
    document.getElementById('content-detail').style.display = '';

    document.getElementById('detail-name').textContent = server.name;
    document.getElementById('detail-addr').textContent = server.serverAddr;
    document.getElementById('detail-port').textContent = server.serverPort;
    document.getElementById('detail-auth').textContent = server.authMethod || 'token';
    document.getElementById('detail-tls').textContent = server.tlsEnable ? '已启用' : '未启用';

    updateStatusUI(server);
    renderProxyTable(server);
    refreshLogs();

    // Auto-refresh logs
    clearInterval(logInterval);
    if (server.running) {
        logInterval = setInterval(refreshLogs, 5000);
    }
}

function updateStatusUI(server) {
    const badge = document.getElementById('detail-status');
    const btnStart = document.getElementById('btn-start');
    const btnStop = document.getElementById('btn-stop');
    const btnRestart = document.getElementById('btn-restart');

    if (server.running) {
        badge.className = 'status-badge running';
        badge.textContent = '运行中';
        btnStart.style.display = 'none';
        btnStop.style.display = '';
        btnRestart.style.display = '';
    } else {
        badge.className = 'status-badge stopped';
        badge.textContent = '已停止';
        btnStart.style.display = '';
        btnStop.style.display = 'none';
        btnRestart.style.display = 'none';
    }
}

function clearSelection() {
    selectedServerId = null;
    document.getElementById('content-empty').style.display = '';
    document.getElementById('content-detail').style.display = 'none';
    clearInterval(logInterval);
}

async function refreshServerStatuses() {
    try {
        const newServers = await api('GET', '/servers');
        servers = newServers;
        renderServerList();
        if (selectedServerId) {
            const s = servers.find(s => s.id === selectedServerId);
            if (s) updateStatusUI(s);
        }
    } catch { /* silent */ }
}

// ======================== Server Modal ========================
function showServerModal(id) {
    editingServerId = id || null;
    const modal = document.getElementById('modal-server');
    const title = document.getElementById('modal-server-title');

    if (id) {
        title.textContent = '编辑服务器';
        const server = servers.find(s => s.id === id);
        if (!server) return;
        document.getElementById('srv-name').value = server.name;
        document.getElementById('srv-addr').value = server.serverAddr;
        document.getElementById('srv-port').value = server.serverPort;
        document.getElementById('srv-auth-method').value = server.authMethod || 'token';
        document.getElementById('srv-token').value = server.authToken || '';
        document.getElementById('srv-user').value = server.user || '';
        document.getElementById('srv-tls').checked = !!server.tlsEnable;
        document.getElementById('srv-autostart').checked = !!server.autoStart;
    } else {
        title.textContent = '添加服务器';
        document.getElementById('server-form').reset();
        document.getElementById('srv-port').value = '7000';
        document.getElementById('srv-tls').checked = false;
        document.getElementById('srv-autostart').checked = true;
    }

    modal.style.display = '';
}

function closeServerModal() {
    document.getElementById('modal-server').style.display = 'none';
    editingServerId = null;
}

function editCurrentServer() {
    if (selectedServerId) showServerModal(selectedServerId);
}

async function handleServerSubmit(e) {
    e.preventDefault();
    const data = {
        name: document.getElementById('srv-name').value.trim(),
        serverAddr: document.getElementById('srv-addr').value.trim(),
        serverPort: parseInt(document.getElementById('srv-port').value),
        authMethod: document.getElementById('srv-auth-method').value,
        authToken: document.getElementById('srv-token').value.trim(),
        user: document.getElementById('srv-user').value.trim(),
        tlsEnable: document.getElementById('srv-tls').checked,
        autoStart: document.getElementById('srv-autostart').checked
    };

    try {
        if (editingServerId) {
            await api('PUT', '/servers/' + editingServerId, data);
            toast('服务器已更新', 'success');
        } else {
            const server = await api('POST', '/servers', data);
            selectedServerId = server.id;
            toast('服务器已添加', 'success');
        }
        closeServerModal();
        await loadServers();
        if (selectedServerId) selectServer(selectedServerId);
    } catch (err) {
        toast(err.message, 'error');
    }
    return false;
}

// 保存服务器配置并重启 frpc
async function handleServerSaveAndRestart() {
    // 手动触发表单验证
    const form = document.getElementById('server-form');
    if (!form.checkValidity()) {
        form.reportValidity();
        return;
    }

    const data = {
        name: document.getElementById('srv-name').value.trim(),
        serverAddr: document.getElementById('srv-addr').value.trim(),
        serverPort: parseInt(document.getElementById('srv-port').value),
        authMethod: document.getElementById('srv-auth-method').value,
        authToken: document.getElementById('srv-token').value.trim(),
        user: document.getElementById('srv-user').value.trim(),
        tlsEnable: document.getElementById('srv-tls').checked,
        autoStart: document.getElementById('srv-autostart').checked
    };

    try {
        let serverId = editingServerId;
        if (editingServerId) {
            await api('PUT', '/servers/' + editingServerId, data);
            toast('服务器已更新', 'success');
        } else {
            const server = await api('POST', '/servers', data);
            serverId = server.id;
            selectedServerId = serverId;
            toast('服务器已添加', 'success');
        }
        closeServerModal();
        await loadServers();

        // 重启该服务器的 frpc
        if (serverId) {
            toast('正在重启 frpc...', 'info');
            try {
                await api('POST', `/servers/${serverId}/restart`);
                toast('frpc 已重启', 'success');
            } catch (err) {
                toast('重启失败: ' + err.message, 'error');
            }
            await loadServers();
        }
        if (selectedServerId) selectServer(selectedServerId);
    } catch (err) {
        toast(err.message, 'error');
    }
}

async function confirmDeleteServer(id) {
    const server = servers.find(s => s.id === id);
    if (!server) return;
    const ok = await showConfirm('删除服务器', `确定要删除服务器 "${server.name}" 吗？此操作不可撤销。`);
    if (!ok) return;
    try {
        await api('DELETE', '/servers/' + id);
        toast('服务器已删除', 'success');
        if (selectedServerId === id) clearSelection();
        await loadServers();
    } catch (err) {
        toast(err.message, 'error');
    }
}

// ======================== Proxy ========================
function renderProxyTable(server) {
    const tbody = document.getElementById('proxy-tbody');
    const empty = document.getElementById('proxy-empty');
    const table = document.getElementById('proxy-table');
    const proxies = server.proxies || [];

    if (proxies.length === 0) {
        table.style.display = 'none';
        empty.style.display = '';
        return;
    }

    table.style.display = '';
    empty.style.display = 'none';

    tbody.innerHTML = proxies.map(p => {
        let remote = '';
        if (p.type === 'tcp' || p.type === 'udp') {
            remote = p.remotePort ? `:${p.remotePort}` : '-';
        } else {
            const parts = [];
            if (p.customDomains && p.customDomains.length > 0) parts.push(p.customDomains.join(', '));
            if (p.subdomain) parts.push(`子域名: ${p.subdomain}`);
            remote = parts.join('; ') || '-';
        }
        return `<tr>
            <td><strong>${escapeHtml(p.name)}</strong></td>
            <td><span class="type-badge ${p.type}">${p.type.toUpperCase()}</span></td>
            <td>${escapeHtml(p.localIP || '127.0.0.1')}:${p.localPort}</td>
            <td>${escapeHtml(remote)}</td>
            <td class="actions">
                <button class="btn-text" onclick="showProxyModal('${p.id}')">编辑</button>
                <button class="btn-text danger" onclick="confirmDeleteProxy('${p.id}')">删除</button>
            </td>
        </tr>`;
    }).join('');
}

function showProxyModal(proxyId) {
    editingProxyId = proxyId || null;
    const modal = document.getElementById('modal-proxy');
    const title = document.getElementById('modal-proxy-title');

    if (proxyId) {
        title.textContent = '编辑代理规则';
        const server = servers.find(s => s.id === selectedServerId);
        const proxy = server && (server.proxies || []).find(p => p.id === proxyId);
        if (!proxy) return;
        document.getElementById('proxy-name').value = proxy.name;
        document.getElementById('proxy-type').value = proxy.type;
        document.getElementById('proxy-local-ip').value = proxy.localIP || '127.0.0.1';
        document.getElementById('proxy-local-port').value = proxy.localPort;
        document.getElementById('proxy-remote-port').value = proxy.remotePort || '';
        document.getElementById('proxy-domains').value = (proxy.customDomains || []).join(', ');
        document.getElementById('proxy-subdomain').value = proxy.subdomain || '';
    } else {
        title.textContent = '添加代理规则';
        document.getElementById('proxy-form').reset();
        document.getElementById('proxy-local-ip').value = '127.0.0.1';
    }

    onProxyTypeChange();
    modal.style.display = '';
}

function closeProxyModal() {
    document.getElementById('modal-proxy').style.display = 'none';
    editingProxyId = null;
}

function onProxyTypeChange() {
    const type = document.getElementById('proxy-type').value;
    const tcpUdp = document.getElementById('proxy-tcp-udp-fields');
    const httpFields = document.getElementById('proxy-http-fields');
    if (type === 'tcp' || type === 'udp') {
        tcpUdp.style.display = '';
        httpFields.style.display = 'none';
    } else {
        tcpUdp.style.display = 'none';
        httpFields.style.display = '';
    }
}

async function handleProxySubmit(e) {
    e.preventDefault();
    if (!selectedServerId) return false;

    const type = document.getElementById('proxy-type').value;
    const domainsStr = document.getElementById('proxy-domains').value.trim();
    const data = {
        name: document.getElementById('proxy-name').value.trim(),
        type: type,
        localIP: document.getElementById('proxy-local-ip').value.trim() || '127.0.0.1',
        localPort: parseInt(document.getElementById('proxy-local-port').value),
        remotePort: parseInt(document.getElementById('proxy-remote-port').value) || undefined,
        customDomains: domainsStr ? domainsStr.split(/[,，]/).map(s => s.trim()).filter(Boolean) : [],
        subdomain: document.getElementById('proxy-subdomain').value.trim()
    };

    try {
        if (editingProxyId) {
            await api('PUT', `/servers/${selectedServerId}/proxies/${editingProxyId}`, data);
            toast('代理规则已更新', 'success');
        } else {
            await api('POST', `/servers/${selectedServerId}/proxies`, data);
            toast('代理规则已添加', 'success');
        }
        closeProxyModal();
        await loadServers();
        if (selectedServerId) selectServer(selectedServerId);
    } catch (err) {
        toast(err.message, 'error');
    }
    return false;
}

// 保存代理规则并重启 frpc
async function handleProxySaveAndRestart() {
    if (!selectedServerId) return;

    const form = document.getElementById('proxy-form');
    if (!form.checkValidity()) {
        form.reportValidity();
        return;
    }

    const type = document.getElementById('proxy-type').value;
    const domainsStr = document.getElementById('proxy-domains').value.trim();
    const data = {
        name: document.getElementById('proxy-name').value.trim(),
        type: type,
        localIP: document.getElementById('proxy-local-ip').value.trim() || '127.0.0.1',
        localPort: parseInt(document.getElementById('proxy-local-port').value),
        remotePort: parseInt(document.getElementById('proxy-remote-port').value) || undefined,
        customDomains: domainsStr ? domainsStr.split(/[,，]/).map(s => s.trim()).filter(Boolean) : [],
        subdomain: document.getElementById('proxy-subdomain').value.trim()
    };

    try {
        if (editingProxyId) {
            await api('PUT', `/servers/${selectedServerId}/proxies/${editingProxyId}`, data);
            toast('代理规则已更新', 'success');
        } else {
            await api('POST', `/servers/${selectedServerId}/proxies`, data);
            toast('代理规则已添加', 'success');
        }
        closeProxyModal();
        await loadServers();

        // 重启当前服务器的 frpc
        toast('正在重启 frpc...', 'info');
        try {
            await api('POST', `/servers/${selectedServerId}/restart`);
            toast('frpc 已重启', 'success');
        } catch (err) {
            toast('重启失败: ' + err.message, 'error');
        }
        await loadServers();
        if (selectedServerId) selectServer(selectedServerId);
    } catch (err) {
        toast(err.message, 'error');
    }
}

async function confirmDeleteProxy(proxyId) {
    const ok = await showConfirm('删除代理规则', '确定要删除这个代理规则吗？');
    if (!ok) return;
    try {
        await api('DELETE', `/servers/${selectedServerId}/proxies/${proxyId}`);
        toast('代理规则已删除', 'success');
        await loadServers();
        if (selectedServerId) selectServer(selectedServerId);
    } catch (err) {
        toast(err.message, 'error');
    }
}

// ======================== Process Control ========================
async function handleStart() {
    if (!selectedServerId) return;
    try {
        await api('POST', `/servers/${selectedServerId}/start`);
        toast('frpc 已启动', 'success');
        await loadServers();
        if (selectedServerId) selectServer(selectedServerId);
        clearInterval(logInterval);
        logInterval = setInterval(refreshLogs, 5000);
    } catch (err) {
        toast(err.message, 'error');
    }
}

async function handleStop() {
    if (!selectedServerId) return;
    try {
        await api('POST', `/servers/${selectedServerId}/stop`);
        toast('frpc 已停止', 'success');
        clearInterval(logInterval);
        await loadServers();
        if (selectedServerId) selectServer(selectedServerId);
    } catch (err) {
        toast(err.message, 'error');
    }
}

async function handleRestart() {
    if (!selectedServerId) return;
    try {
        toast('正在重启...', 'info');
        await api('POST', `/servers/${selectedServerId}/restart`);
        toast('frpc 已重启', 'success');
        clearInterval(logInterval);
        logInterval = setInterval(refreshLogs, 5000);
        await loadServers();
        if (selectedServerId) selectServer(selectedServerId);
    } catch (err) {
        toast('重启失败: ' + err.message, 'error');
    }
}

async function refreshLogs() {
    if (!selectedServerId) return;
    try {
        const data = await api('GET', `/servers/${selectedServerId}/logs`);
        const el = document.getElementById('log-output');
        el.textContent = data.logs || '暂无日志';
        el.scrollTop = el.scrollHeight;
    } catch { /* silent */ }
}

// ======================== Version Management ========================
async function checkFrpcVersion() {
    try {
        const data = await api('GET', '/frpc/version');
        frpcInstalled = data.installed;
        const badge = document.getElementById('frpc-version-badge');
        if (data.installed && data.version) {
            badge.textContent = `frpc v${data.version}`;
            badge.className = 'version-badge';
        } else {
            badge.textContent = 'frpc 未安装';
            badge.className = 'version-badge warning';
        }
    } catch { /* silent */ }
}

function showVersionModal() {
    document.getElementById('modal-version').style.display = '';
    checkCurrentVersion();
    checkLatestVersion();
}

function closeVersionModal() {
    document.getElementById('modal-version').style.display = 'none';
}

async function checkCurrentVersion() {
    const el = document.getElementById('version-current');
    const btnUninstall = document.getElementById('btn-uninstall-frpc');
    try {
        const data = await api('GET', '/frpc/version');
        el.textContent = data.installed ? (data.version || '未知') : '未安装';
        // 已安装时显示卸载按钮
        if (btnUninstall) btnUninstall.style.display = data.installed ? '' : 'none';
    } catch {
        el.textContent = '检测失败';
        if (btnUninstall) btnUninstall.style.display = 'none';
    }
}

async function handleUninstallFrpc() {
    const ok = await showConfirm('卸载 frpc', '确定要卸载 frpc 客户端吗？所有正在运行的 frpc 进程将被停止。');
    if (!ok) return;
    try {
        await api('POST', '/frpc/uninstall');
        toast('frpc 已卸载', 'success');
        checkFrpcVersion();
        checkCurrentVersion();
    } catch (err) {
        toast('卸载失败: ' + err.message, 'error');
    }
}

async function checkLatestVersion() {
    const el = document.getElementById('version-latest');
    const btn = document.getElementById('btn-check-latest');
    el.textContent = '检测中...';
    btn.disabled = true;
    try {
        const data = await api('GET', '/frpc/latest');
        el.textContent = data.version || '获取失败';
        // Auto-fill install version
        if (data.version) {
            document.getElementById('install-version').value = data.version;
        }
    } catch {
        el.textContent = '获取失败';
    }
    btn.disabled = false;
}

async function handleOnlineInstall() {
    const version = document.getElementById('install-version').value.trim();
    if (!version) {
        toast('请输入版本号', 'error');
        return;
    }
    const btn = document.getElementById('btn-install');
    const progress = document.getElementById('install-progress');
    const progressText = document.getElementById('progress-text');

    btn.disabled = true;
    progress.style.display = '';
    progressText.textContent = `正在下载 frpc v${version}（从 GitHub 下载可能需要几分钟）...`;

    try {
        await api('POST', '/frpc/install', { version });
        // 安装已在后台启动，开始轮询进度
        await pollInstallStatus();
    } catch (err) {
        toast('安装失败: ' + err.message, 'error');
        btn.disabled = false;
        progress.style.display = 'none';
    }
}

async function handleFileUpload(e) {
    const file = e.target.files[0];
    if (!file) return;

    // 验证文件类型：允许无后缀名的文件、.tar.gz、.tar、.tgz、.zip
    const name = file.name;
    const hasExt = name.includes('.') && !name.startsWith('.');
    if (hasExt) {
        const allowed = ['.tar.gz', '.tar', '.tgz', '.zip'];
        const lowerName = name.toLowerCase();
        if (!allowed.some(ext => lowerName.endsWith(ext))) {
            toast('不支持的文件类型，请上传 frpc 二进制文件（无后缀）或压缩包（.tar.gz / .tar / .tgz / .zip）', 'error');
            e.target.value = '';
            return;
        }
    }

    const progress = document.getElementById('install-progress');
    const progressText = document.getElementById('progress-text');
    progress.style.display = '';
    progressText.textContent = `正在上传并安装 ${file.name}...`;

    const formData = new FormData();
    formData.append('file', file);

    const btn = document.getElementById('btn-install');
    if (btn) btn.disabled = true;

    try {
        const res = await fetch(API_BASE + '/frpc/upload', {
            method: 'POST',
            body: formData
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        // 上传成功，后台正在安装，轮询进度
        await pollInstallStatus();
    } catch (err) {
        toast('上传失败: ' + err.message, 'error');
        if (btn) btn.disabled = false;
        progress.style.display = 'none';
    }
    e.target.value = '';
}

// 轮询安装进度，直到完成或失败
async function pollInstallStatus() {
    const progress = document.getElementById('install-progress');
    const progressText = document.getElementById('progress-text');
    const btn = document.getElementById('btn-install');

    const poll = async () => {
        try {
            const status = await api('GET', '/frpc/install-status');

            if (status.status === 'downloading') {
                progressText.textContent = status.message || '正在下载...';
            } else if (status.status === 'extracting') {
                progressText.textContent = status.message || '正在解压安装...';
            } else if (status.status === 'done') {
                // 安装成功
                toast('frpc 安装成功' + (status.version ? ` (v${status.version})` : ''), 'success');
                progress.style.display = 'none';
                if (btn) btn.disabled = false;
                checkFrpcVersion();
                checkCurrentVersion();
                return; // 停止轮询
            } else if (status.status === 'error') {
                // 安装失败
                toast('安装失败: ' + (status.message || '未知错误'), 'error');
                progress.style.display = 'none';
                if (btn) btn.disabled = false;
                return; // 停止轮询
            } else {
                // idle 或其他：任务可能还没开始或已结束
                progress.style.display = 'none';
                if (btn) btn.disabled = false;
                return;
            }

            // 继续轮询（每 2 秒查一次）
            setTimeout(poll, 2000);
        } catch {
            // API 请求失败，继续重试
            setTimeout(poll, 3000);
        }
    };

    // 首次延迟 1 秒后开始轮询
    setTimeout(poll, 1000);
}

// Drag & drop support
document.addEventListener('DOMContentLoaded', () => {
    const area = document.getElementById('upload-area');
    if (!area) return;
    area.addEventListener('dragover', e => { e.preventDefault(); area.style.borderColor = 'var(--accent)'; });
    area.addEventListener('dragleave', () => { area.style.borderColor = ''; });
    area.addEventListener('drop', e => {
        e.preventDefault();
        area.style.borderColor = '';
        if (e.dataTransfer.files.length > 0) {
            const input = document.getElementById('upload-file');
            input.files = e.dataTransfer.files;
            handleFileUpload({ target: input });
        }
    });
});

// ======================== Theme ========================
// FnOS 通过 <body theme-mode="dark"> 标识暗色模式，无该属性则为亮色
// 优先读取 FnOS 父页面的 theme-mode，其次读自身 body，最后默认 dark

function detectFnOSTheme() {
    // 1. 尝试读取父页面（FnOS 桌面）的 body theme-mode
    try {
        const parentMode = window.parent.document.body.getAttribute('theme-mode');
        if (parentMode) return parentMode === 'dark' ? 'dark' : 'light';
    } catch (e) { /* 跨域限制，忽略 */ }

    // 2. 读取自身 body 的 theme-mode（FnOS 可能直接注入到 iframe）
    const selfMode = document.body.getAttribute('theme-mode');
    if (selfMode) return selfMode === 'dark' ? 'dark' : 'light';

    // 3. 没有 theme-mode 属性，默认 dark
    return 'dark';
}

function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
}

function initTheme() {
    // 初始检测并应用
    applyTheme(detectFnOSTheme());

    // 监听父页面 body 的 theme-mode 变化（MutationObserver）
    try {
        const targetBody = window.parent.document.body;
        const observer = new MutationObserver(() => {
            const mode = targetBody.getAttribute('theme-mode');
            applyTheme(mode === 'dark' ? 'dark' : 'light');
        });
        observer.observe(targetBody, { attributes: true, attributeFilter: ['theme-mode'] });
    } catch (e) {
        // 跨域无法访问父页面，监听自身 body
        const observer = new MutationObserver(() => {
            const mode = document.body.getAttribute('theme-mode');
            if (mode) applyTheme(mode === 'dark' ? 'dark' : 'light');
        });
        observer.observe(document.body, { attributes: true, attributeFilter: ['theme-mode'] });
    }
}

// ======================== Sidebar ========================
function toggleSidebar() {
    document.getElementById('sidebar').classList.toggle('hidden');
}

// ======================== Confirm Dialog ========================
function showConfirm(title, message) {
    return new Promise(resolve => {
        const modal = document.getElementById('modal-confirm');
        document.getElementById('confirm-title').textContent = title;
        document.getElementById('confirm-message').textContent = message;
        modal.style.display = '';

        const btnOk = document.getElementById('confirm-ok');
        const btnCancel = document.getElementById('confirm-cancel');

        function cleanup() {
            modal.style.display = 'none';
            btnOk.removeEventListener('click', onOk);
            btnCancel.removeEventListener('click', onCancel);
        }

        function onOk() { cleanup(); resolve(true); }
        function onCancel() { cleanup(); resolve(false); }

        btnOk.addEventListener('click', onOk);
        btnCancel.addEventListener('click', onCancel);
    });
}

// ======================== Toast ========================
function toast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
        el.classList.add('fadeOut');
        setTimeout(() => el.remove(), 300);
    }, 3000);
}

// ======================== Utilities ========================
function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ======================== Bootstrap ========================
init();
