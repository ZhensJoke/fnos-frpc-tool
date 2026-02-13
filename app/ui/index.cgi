#!/bin/bash

# FRP客户端管理 - CGI 网关
# 通过 FnOS 内置 Web Server 访问应用，无需额外端口
# - 静态文件：直接从 www 目录读取返回
# - API 请求：通过 Unix socket 代理到本地 Node.js 服务

APP_NAME="${TRIM_APPNAME:-ZhensJoke.FrpcWebGUI}"
STATIC_DIR="${TRIM_APPDEST:-/var/apps/${APP_NAME}/target}/www"
SOCK_PATH="${TRIM_PKGVAR:-/var/apps/${APP_NAME}/var}/server.sock"

# -------- 解析请求路径 --------
URI_NO_QUERY="${REQUEST_URI%%\?*}"
QUERY_STRING_PART="${REQUEST_URI#*\?}"
if [ "$QUERY_STRING_PART" = "$REQUEST_URI" ]; then
    QUERY_STRING_PART=""
fi

REL_PATH="/"
case "$URI_NO_QUERY" in
    *index.cgi*)
        REL_PATH="${URI_NO_QUERY#*index.cgi}"
        ;;
esac

if [ -z "$REL_PATH" ] || [ "$REL_PATH" = "/" ]; then
    REL_PATH="/index.html"
fi

# 防御: 禁止 .. 越级访问
if echo "$REL_PATH" | grep -q '\.\.'; then
    echo "Status: 400 Bad Request"
    echo "Content-Type: text/plain; charset=utf-8"
    echo ""
    echo "Bad Request"
    exit 0
fi

# -------- API 请求: 通过 Unix socket 代理到 Node.js --------
if echo "$REL_PATH" | grep -q '^/api/'; then
    API_URL="http://localhost${REL_PATH}"
    if [ -n "$QUERY_STRING_PART" ]; then
        API_URL="${API_URL}?${QUERY_STRING_PART}"
    fi

    METHOD="${REQUEST_METHOD:-GET}"

    # 临时文件：存请求 body 和响应 body
    BODY_IN=$(mktemp 2>/dev/null || echo "/tmp/cgi_in_$$")
    BODY_OUT=$(mktemp 2>/dev/null || echo "/tmp/cgi_out_$$")
    trap "rm -f '$BODY_IN' '$BODY_OUT'" EXIT

    # 用 set -- 构建参数数组（避免 Content-Type 含空格时被 bash 分词破坏 boundary）
    set -- -s --unix-socket "${SOCK_PATH}" --connect-timeout 5 --max-time 30 -X "${METHOD}"

    # 传递 Content-Type（multipart 上传时值含 boundary，必须整体引用）
    if [ -n "$CONTENT_TYPE" ]; then
        set -- "$@" -H "Content-Type: ${CONTENT_TYPE}"
    fi

    # 对于有 body 的请求，从 stdin 读取
    if [ "$METHOD" = "POST" ] || [ "$METHOD" = "PUT" ] || [ "$METHOD" = "DELETE" ]; then
        if [ -n "$CONTENT_LENGTH" ] && [ "$CONTENT_LENGTH" -gt 0 ] 2>/dev/null; then
            # 用 head -c 高效读取（比 dd bs=1 快几个数量级）
            head -c "$CONTENT_LENGTH" > "$BODY_IN"
            set -- "$@" --data-binary "@${BODY_IN}"
        fi
    fi

    # 执行请求：body 输出到文件，状态码通过 -w 获取
    HTTP_CODE=$(curl "$@" -o "$BODY_OUT" -w '%{http_code}' "${API_URL}" 2>/dev/null)
    CURL_EXIT=$?

    # 如果 curl 失败（socket 不存在、连接超时等）
    if [ $CURL_EXIT -ne 0 ] || [ -z "$HTTP_CODE" ]; then
        echo "Status: 502 Bad Gateway"
        echo "Content-Type: application/json; charset=utf-8"
        echo ""
        echo "{\"error\":\"服务未启动或连接超时(curl exit: ${CURL_EXIT})，请在应用中心启动 FRP客户端管理\"}"
        exit 0
    fi

    # 返回响应
    # 根据 HTTP 状态码设置 Status 行
    case "$HTTP_CODE" in
        200) echo "Status: 200 OK" ;;
        201) echo "Status: 201 Created" ;;
        400) echo "Status: 400 Bad Request" ;;
        401) echo "Status: 401 Unauthorized" ;;
        403) echo "Status: 403 Forbidden" ;;
        404) echo "Status: 404 Not Found" ;;
        500) echo "Status: 500 Internal Server Error" ;;
        *)   echo "Status: ${HTTP_CODE}" ;;
    esac

    echo "Content-Type: application/json; charset=utf-8"
    echo ""
    cat "$BODY_OUT"
    exit 0
fi

# -------- 静态文件: 直接返回 --------
TARGET_FILE="${STATIC_DIR}${REL_PATH}"

if [ ! -f "$TARGET_FILE" ]; then
    TARGET_FILE="${STATIC_DIR}/index.html"
    if [ ! -f "$TARGET_FILE" ]; then
        echo "Status: 404 Not Found"
        echo "Content-Type: text/plain; charset=utf-8"
        echo ""
        echo "404 Not Found: ${REL_PATH}"
        exit 0
    fi
fi

ext="${TARGET_FILE##*.}"
case "$ext" in
    html|htm) mime="text/html; charset=utf-8" ;;
    css)      mime="text/css; charset=utf-8" ;;
    js)       mime="application/javascript; charset=utf-8" ;;
    json)     mime="application/json; charset=utf-8" ;;
    jpg|jpeg) mime="image/jpeg" ;;
    png)      mime="image/png" ;;
    gif)      mime="image/gif" ;;
    svg)      mime="image/svg+xml" ;;
    ico)      mime="image/x-icon" ;;
    woff)     mime="font/woff" ;;
    woff2)    mime="font/woff2" ;;
    ttf)      mime="font/ttf" ;;
    txt|log)  mime="text/plain; charset=utf-8" ;;
    *)        mime="application/octet-stream" ;;
esac

echo "Content-Type: $mime"
echo ""
cat "$TARGET_FILE"
