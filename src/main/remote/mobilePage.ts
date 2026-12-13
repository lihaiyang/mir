/**
 * 移动端远程控制台单页 HTML（通过本地 HTTP + WebSocket 与 MIR 主进程实时通信）。
 * 零外部 CDN 依赖，手机浏览器 / PWA 扫码即开。
 */
export function renderMobilePage(token: string): string {
  const safeToken = JSON.stringify(token)
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="theme-color" content="#0f1117" />
  <title>Mirai Remote</title>
  <style>
    :root {
      --bg: #0f1117;
      --surface: #171a23;
      --surface-2: #1f2430;
      --border: rgba(255, 255, 255, 0.09);
      --text: #eef1f7;
      --muted: #94a3b8;
      --accent: #0b6da9;
      --accent-soft: rgba(11, 109, 169, 0.18);
      --ok: #10b981;
      --warn: #f59e0b;
      --err: #ef4444;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .app {
      display: flex; flex-direction: column; height: 100dvh; max-width: 760px; margin: 0 auto;
    }
    .header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 12px 14px; border-bottom: 1px solid var(--border); background: var(--surface);
      padding-top: max(12px, env(safe-area-inset-top));
    }
    .title-wrap { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--warn); flex-shrink: 0; }
    .dot.ok { background: var(--ok); }
    .dot.err { background: var(--err); }
    .title { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sub { font-size: 11px; color: var(--muted); }
    .chips {
      display: flex; gap: 6px; padding: 8px 12px; overflow-x: auto;
      border-bottom: 1px solid var(--border); background: var(--bg); flex-shrink: 0;
    }
    .chip {
      border: 1px solid var(--border); background: var(--surface); color: var(--text);
      border-radius: 999px; padding: 5px 11px; font-size: 12px; white-space: nowrap; cursor: pointer;
    }
    .chip.stop { border-color: rgba(239, 68, 68, 0.45); color: #fca5a5; }
    .messages {
      flex: 1; overflow-y: auto; padding: 14px 12px; display: flex; flex-direction: column; gap: 10px;
    }
    .msg {
      padding: 10px 12px; border-radius: 12px; font-size: 14px; line-height: 1.55;
      white-space: pre-wrap; word-break: break-word; max-width: 92%;
    }
    .msg.user {
      align-self: flex-end; background: var(--accent); color: #fff; border-bottom-right-radius: 4px;
    }
    .msg.agent {
      align-self: flex-start; background: var(--surface); border: 1px solid var(--border); border-bottom-left-radius: 4px;
    }
    .msg.notice {
      align-self: center; background: var(--surface-2); color: var(--muted); font-size: 12px; max-width: 100%;
    }
    .msg.tool {
      align-self: flex-start; background: var(--surface-2); border: 1px solid var(--border);
      font-size: 12px; color: var(--muted); max-width: 96%;
    }
    .perm-card {
      margin: 0 12px 8px; padding: 12px; border-radius: 10px;
      background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.35);
    }
    .perm-title { font-size: 13px; font-weight: 600; margin-bottom: 8px; }
    .perm-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .perm-btn {
      border: 1px solid var(--border); background: var(--surface); color: var(--text);
      border-radius: 8px; padding: 7px 12px; font-size: 12px; cursor: pointer;
    }
    .perm-btn.primary { background: var(--accent); border-color: transparent; color: #fff; }
    .composer {
      display: flex; gap: 8px; padding: 10px 12px;
      padding-bottom: max(10px, env(safe-area-inset-bottom));
      border-top: 1px solid var(--border); background: var(--surface);
    }
    .input {
      flex: 1; min-height: 40px; max-height: 120px; resize: none;
      border-radius: 10px; border: 1px solid var(--border); background: var(--bg);
      color: var(--text); padding: 9px 12px; font-size: 15px; outline: none;
    }
    .send-btn {
      border: none; border-radius: 10px; background: var(--accent); color: #fff;
      padding: 0 16px; font-size: 14px; font-weight: 600; cursor: pointer;
    }
    .send-btn:disabled { opacity: 0.5; }
  </style>
</head>
<body>
  <div class="app">
    <div class="header">
      <div class="title-wrap">
        <span id="dot" class="dot"></span>
        <div>
          <div class="title">Mirai Remote · mir-harness</div>
          <div id="sub" class="sub">正在连接…</div>
        </div>
      </div>
    </div>

    <div class="chips">
      <button class="chip" onclick="sendCmd('/status')">/status</button>
      <button class="chip" onclick="sendCmd('/new')">/new 新会话</button>
      <button class="chip stop" onclick="sendCmd('/stop')">/stop 中止</button>
    </div>

    <div id="messages" class="messages"></div>
    <div id="perms"></div>

    <form class="composer" onsubmit="onSubmit(event)">
      <textarea id="input" class="input" rows="1" placeholder="输入指令或问题…"></textarea>
      <button id="sendBtn" class="send-btn" type="submit">发送</button>
    </form>
  </div>

  <script>
    const TOKEN = ${safeToken};
    const dotEl = document.getElementById('dot');
    const subEl = document.getElementById('sub');
    const messagesEl = document.getElementById('messages');
    const permsEl = document.getElementById('perms');
    const inputEl = document.getElementById('input');
    const sendBtn = document.getElementById('sendBtn');

    let ws = null;
    let streamingNode = null;
    const toolNodes = new Map();
    const pendingPerms = new Map();

    function scrollToBottom() {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function appendMsg(kind, text) {
      const div = document.createElement('div');
      div.className = 'msg ' + kind;
      div.textContent = text;
      messagesEl.appendChild(div);
      scrollToBottom();
      return div;
    }

    function renderPerms() {
      permsEl.innerHTML = '';
      for (const req of pendingPerms.values()) {
        const card = document.createElement('div');
        card.className = 'perm-card';
        const title = document.createElement('div');
        title.className = 'perm-title';
        title.textContent = '🔐 权限请求：' + (req.toolCall?.title || '工具调用');
        card.appendChild(title);

        const actions = document.createElement('div');
        actions.className = 'perm-actions';
        (req.options || []).forEach((opt, idx) => {
          const btn = document.createElement('button');
          btn.className = 'perm-btn' + (idx === 0 ? ' primary' : '');
          btn.textContent = opt.name;
          btn.onclick = () => {
            if (ws && ws.readyState === 1) {
              ws.send(JSON.stringify({ type: 'permission', requestId: req.requestId, optionId: opt.optionId }));
            }
          };
          actions.appendChild(btn);
        });
        card.appendChild(actions);
        permsEl.appendChild(card);
      }
    }

    function connect() {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(proto + '//' + location.host + '/ws?token=' + encodeURIComponent(TOKEN));

      ws.onopen = () => {
        dotEl.className = 'dot ok';
        subEl.textContent = '已连接 · 实时同步';
        sendBtn.disabled = false;
      };

      ws.onclose = () => {
        dotEl.className = 'dot err';
        subEl.textContent = '连接断开，正在重连…';
        sendBtn.disabled = true;
        setTimeout(connect, 2000);
      };

      ws.onmessage = (ev) => {
        let data;
        try { data = JSON.parse(ev.data); } catch { return; }

        if (data.type === 'meta') {
          subEl.textContent = (data.agentId || 'mir-harness') + ' @ ' + (data.cwd || '');
          return;
        }
        if (data.type === 'notice') {
          appendMsg('notice', data.text || '');
          return;
        }
        if (data.type === 'user') {
          streamingNode = null;
          appendMsg('user', data.text || '');
          return;
        }
        if (data.type === 'agent_chunk') {
          if (!streamingNode) streamingNode = appendMsg('agent', '');
          streamingNode.textContent += data.text || '';
          scrollToBottom();
          return;
        }
        if (data.type === 'prompt_end') {
          streamingNode = null;
          if (data.error) appendMsg('notice', '❌ ' + data.error);
          return;
        }
        if (data.type === 'tool') {
          let node = toolNodes.get(data.toolCallId);
          if (!node) {
            node = appendMsg('tool', '');
            toolNodes.set(data.toolCallId, node);
          }
          node.textContent = '🔧 ' + (data.title || data.toolCallId) + ' [' + (data.status || 'running') + ']';
          scrollToBottom();
          return;
        }
        if (data.type === 'permission_request') {
          pendingPerms.set(data.request.requestId, data.request);
          renderPerms();
          return;
        }
        if (data.type === 'permission_resolved') {
          pendingPerms.delete(data.requestId);
          renderPerms();
        }
      };
    }

    function sendCmd(text) {
      if (!ws || ws.readyState !== 1 || !text.trim()) return;
      ws.send(JSON.stringify({ type: 'prompt', text: text.trim() }));
    }

    function onSubmit(e) {
      e.preventDefault();
      const text = inputEl.value.trim();
      if (!text) return;
      sendCmd(text);
      inputEl.value = '';
      inputEl.style.height = 'auto';
    }

    inputEl.addEventListener('input', () => {
      inputEl.style.height = 'auto';
      inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + 'px';
    });

    connect();
  </script>
</body>
</html>`
}
