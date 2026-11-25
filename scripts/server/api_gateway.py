#!/usr/bin/env python3
"""
API gateway backend for mobile-gym (Nginx companion).

Feature parity with Vite apiGatewayPlugin:
- POST /api/gw/fetch  — JSON body CORS proxy (cookie jar + streaming cap)
- *    /api/gw/proxy  — Transparent streaming proxy (header forwarding + retry)
- Per-session cookie jar (x-gw-session header)
- 404 response cache for proxy GET (5 min TTL, max 500 entries)
- Force accept-encoding: identity to upstream

Security controls (env vars):
- API_GATEWAY_HOST               Bind address (default: 127.0.0.1)
- API_GATEWAY_ALLOW_PRIVATE      Set to 1/true to allow private/loopback/link-local targets (default: disabled)
- API_GATEWAY_ALLOW_HOSTS        Optional comma-separated host allowlist (fallback: VITE_GW_ALLOW_HOSTS)
- API_GATEWAY_MAX_RESPONSE_BYTES Max upstream response body size in bytes (default: 20 MiB)

Usage (single worker, dev):
    python scripts/server/api_gateway.py --port 4181

Usage (multi-worker, production):
    uvicorn scripts.server.api_gateway:app --host 127.0.0.1 --port 4181 --workers 8
"""

import argparse
import asyncio
import ipaddress
import os
import socket
import time
from collections import OrderedDict
from contextlib import asynccontextmanager
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import ParseResult, urljoin, urlparse

import httpx
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

# ── Security & Resource Limits ────────────────────────────────────────────

_DEFAULT_MAX_RESPONSE_BYTES = 20 * 1024 * 1024  # 20 MiB
_MAX_REDIRECTS = 5
_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})


class _GatewayReject(Exception):
    """Raised when a target URL or upstream response violates gateway policy."""

    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def _allow_private_targets() -> bool:
    return os.environ.get("API_GATEWAY_ALLOW_PRIVATE", "").strip().lower() in ("1", "true", "yes")


def _allowed_hosts() -> set[str]:
    raw = os.environ.get("API_GATEWAY_ALLOW_HOSTS") or os.environ.get("VITE_GW_ALLOW_HOSTS") or ""
    return {h.strip().lower().rstrip(".") for h in raw.split(",") if h.strip()}


def _max_response_bytes() -> int:
    raw = os.environ.get("API_GATEWAY_MAX_RESPONSE_BYTES", "").strip()
    if raw:
        try:
            value = int(raw)
            if value > 0:
                return value
        except ValueError:
            pass
    return _DEFAULT_MAX_RESPONSE_BYTES


def _is_forbidden_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
        or not ip.is_global
    )


def _is_forbidden_hostname(host: str) -> bool:
    norm = host.strip().lower().rstrip(".")
    return (
        not norm
        or norm == "localhost"
        or norm.endswith(".localhost")
        or norm.endswith(".local")
        or norm.endswith(".internal")
    )


async def _resolve_host_ips(
    host: str, port: int
) -> list[ipaddress.IPv4Address | ipaddress.IPv6Address]:
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    ips: list[ipaddress.IPv4Address | ipaddress.IPv6Address] = []
    for info in infos:
        sockaddr = info[4]
        if sockaddr:
            ip_str = sockaddr[0].split("%", 1)[0]
            ips.append(ipaddress.ip_address(ip_str))
    return ips


async def _validate_target_url(target: str) -> ParseResult:
    parsed = urlparse(target)
    if parsed.scheme not in ("http", "https"):
        raise _GatewayReject(400, "Only http/https protocols are allowed")

    hostname = parsed.hostname
    if not hostname:
        raise _GatewayReject(400, "Missing target host")

    norm_host = hostname.strip().lower().rstrip(".")
    allow_hosts = _allowed_hosts()
    if allow_hosts and norm_host not in allow_hosts:
        raise _GatewayReject(403, f"Target host '{norm_host}' is not allowed")

    if not _allow_private_targets():
        if _is_forbidden_hostname(norm_host):
            raise _GatewayReject(403, f"Target host '{norm_host}' is not allowed")
        try:
            literal_ip = ipaddress.ip_address(norm_host)
        except ValueError:
            literal_ip = None

        if literal_ip is not None:
            if _is_forbidden_ip(literal_ip):
                raise _GatewayReject(403, f"Target address '{norm_host}' is not allowed")
        else:
            port = parsed.port or (443 if parsed.scheme == "https" else 80)
            ips = await _resolve_host_ips(norm_host, port)
            if not ips:
                raise _GatewayReject(502, f"Could not resolve target host '{norm_host}'")
            for ip in ips:
                if _is_forbidden_ip(ip):
                    raise _GatewayReject(403, f"Target host '{norm_host}' resolves to a disallowed address")

    return parsed


# ── Per-worker HTTP client (created lazily) ───────────────────────────────

_client: httpx.AsyncClient | None = None


async def get_client() -> httpx.AsyncClient:
    global _client
    if _client is None or _client.is_closed:
        _client = httpx.AsyncClient(
            timeout=httpx.Timeout(30.0, connect=5.0),
            # Redirects are followed manually in _send_upstream so every hop is
            # checked against SSRF/allowlist rules before connecting.
            follow_redirects=False,
            limits=httpx.Limits(
                max_connections=100,
                max_keepalive_connections=20,
            ),
        )
    return _client


# ── Cookie Jar (per session, per worker) ──────────────────────────────────

_cookie_jars: dict[str, dict[str, dict[str, dict]]] = {}
# session_id -> host -> cookie_name -> {value, expires_at?}


def _get_session_id(request: Request) -> str:
    return request.headers.get("x-gw-session", "anon")


def _store_cookies(session_id: str, host: str, set_cookies: list[str]):
    if not set_cookies:
        return
    jar = _cookie_jars.setdefault(session_id, {})
    host_map = jar.setdefault(host, {})
    now = time.time()
    for sc in set_cookies:
        cookie = SimpleCookie(sc)
        for name, morsel in cookie.items():
            expires_at = None
            if morsel["max-age"]:
                try:
                    expires_at = now + int(morsel["max-age"])
                except ValueError:
                    pass
            if expires_at is not None and expires_at <= now:
                host_map.pop(name, None)
            else:
                host_map[name] = {"value": morsel.value, "expires_at": expires_at}


def _build_cookie_header(session_id: str, host: str) -> str | None:
    jar = _cookie_jars.get(session_id)
    if not jar:
        return None
    host_map = jar.get(host)
    if not host_map:
        return None
    now = time.time()
    pairs = []
    expired = []
    for name, entry in host_map.items():
        if entry.get("expires_at") is not None and entry["expires_at"] <= now:
            expired.append(name)
            continue
        pairs.append(f"{name}={entry['value']}")
    for name in expired:
        del host_map[name]
    return "; ".join(pairs) if pairs else None


# ── Proxy 404 Cache ──────────────────────────────────────────────────────

_PROXY_404_MAX = 500
_PROXY_404_TTL = 300  # 5 min

_proxy_404_cache: OrderedDict[str, float] = OrderedDict()


def _proxy_404_get(url: str) -> bool:
    expires_at = _proxy_404_cache.get(url)
    if expires_at is None:
        return False
    if time.time() > expires_at:
        _proxy_404_cache.pop(url, None)
        return False
    return True


def _proxy_404_set(url: str):
    _proxy_404_cache[url] = time.time() + _PROXY_404_TTL
    while len(_proxy_404_cache) > _PROXY_404_MAX:
        _proxy_404_cache.popitem(last=False)


# ── Hop-by-hop headers to strip ──────────────────────────────────────────

_SKIP_REQUEST_HEADERS = frozenset({
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade", "host",
    "origin", "referer",
    "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", "sec-fetch-user",
    "x-gw-session",
})

_FORWARD_RESPONSE_HEADERS = frozenset({
    "content-type", "cache-control", "expires", "etag",
    "last-modified", "vary",
})

_TRANSIENT_ERRORS = frozenset({
    "ConnectError", "RemoteProtocolError",
    "ReadError", "WriteError",
})


async def _send_upstream(
    *,
    method: str,
    target: str,
    headers: dict[str, str],
    content: bytes | None,
    session_id: str,
) -> tuple[int, httpx.Headers, bytes]:
    """Send an HTTP request with per-hop SSRF validation and bounded response size."""
    client = await get_client()
    max_bytes = _max_response_bytes()
    current_url = target
    current_method = method
    current_body = content
    current_headers = dict(headers)
    caller_set_cookie = any(k.lower() == "cookie" for k in current_headers)

    for _hop in range(_MAX_REDIRECTS + 1):
        parsed = await _validate_target_url(current_url)

        req_headers = dict(current_headers)
        if not caller_set_cookie:
            cookie = _build_cookie_header(session_id, parsed.netloc)
            if cookie:
                req_headers["cookie"] = cookie

        req = client.build_request(
            current_method, current_url, headers=req_headers, content=current_body,
        )
        resp = await client.send(req, stream=True)
        try:
            set_cookies = resp.headers.get_list("set-cookie")
            if set_cookies:
                _store_cookies(session_id, parsed.netloc, set_cookies)

            if resp.status_code in _REDIRECT_STATUSES and "location" in resp.headers:
                location = resp.headers["location"]
                next_url = urljoin(current_url, location)
                next_parsed = urlparse(next_url)
                if next_parsed.netloc != parsed.netloc:
                    for sensitive in ("authorization", "cookie"):
                        for k in [key for key in current_headers if key.lower() == sensitive]:
                            del current_headers[k]
                    caller_set_cookie = False
                if resp.status_code in (301, 302, 303) and current_method not in ("GET", "HEAD"):
                    current_method = "GET"
                    current_body = None
                    for body_hdr in ("content-length", "content-type"):
                        for k in [key for key in current_headers if key.lower() == body_hdr]:
                            del current_headers[k]
                current_url = next_url
                continue

            cl_raw = resp.headers.get("content-length")
            if cl_raw is not None:
                try:
                    if int(cl_raw) > max_bytes:
                        raise _GatewayReject(
                            413, f"Upstream response exceeds {max_bytes} byte limit"
                        )
                except ValueError:
                    pass

            buf = bytearray()
            async for chunk in resp.aiter_bytes():
                if len(buf) + len(chunk) > max_bytes:
                    raise _GatewayReject(
                        413, f"Upstream response exceeds {max_bytes} byte limit"
                    )
                buf.extend(chunk)
            return resp.status_code, resp.headers, bytes(buf)
        finally:
            await resp.aclose()

    raise _GatewayReject(502, "Too many redirects")


# ── Handler: POST /api/gw/fetch ──────────────────────────────────────────

async def handle_fetch(request: Request) -> Response:
    """POST /api/gw/fetch — JSON body CORS proxy with cookie jar."""
    if request.method != "POST":
        return JSONResponse({"error": "Use POST"}, status_code=405)

    try:
        payload = await request.json()
    except Exception:
        return JSONResponse({"error": "Invalid JSON"}, status_code=400)

    target = payload.get("url")
    if not target or not isinstance(target, str):
        return JSONResponse({"error": "Missing payload.url"}, status_code=400)

    session_id = _get_session_id(request)
    method = (payload.get("method") or "GET").upper()
    headers = dict(payload.get("headers") or {})
    body = payload.get("body")

    # Force identity encoding
    header_keys_lower = {k.lower() for k in headers}
    if "accept-encoding" not in header_keys_lower:
        headers["accept-encoding"] = "identity"

    try:
        status_code, upstream_resp_headers, resp_bytes = await _send_upstream(
            method=method,
            target=target,
            headers=headers,
            content=body.encode() if isinstance(body, str) else body,
            session_id=session_id,
        )
    except _GatewayReject as e:
        return JSONResponse({"error": e.message}, status_code=e.status_code)
    except Exception as e:
        etype = type(e).__name__
        msg = str(e)
        print(f"[gw/fetch] upstream error: {etype}: {msg} url={target}")
        return JSONResponse({"error": msg, "type": etype, "url": target}, status_code=502)

    resp_headers: dict[str, str] = {}
    for h in _FORWARD_RESPONSE_HEADERS:
        v = upstream_resp_headers.get(h)
        if v:
            resp_headers[h] = v

    return Response(
        content=resp_bytes,
        status_code=status_code,
        headers=resp_headers,
    )


# ── Handler: /api/gw/proxy ───────────────────────────────────────────────

async def handle_proxy(request: Request) -> Response:
    """GET/POST /api/gw/proxy?url=... — streaming proxy with header forwarding."""
    target = request.query_params.get("url")
    if not target:
        return JSONResponse({"error": "Missing url param"}, status_code=400)

    try:
        await _validate_target_url(target)
    except _GatewayReject as e:
        return JSONResponse({"error": e.message}, status_code=e.status_code)
    except Exception as e:
        etype = type(e).__name__
        msg = str(e)
        print(f"[gw/proxy] target validation error: {etype}: {msg} url={target}")
        return JSONResponse({"error": msg, "type": etype, "url": target}, status_code=502)

    method = request.method
    if method == "GET" and _proxy_404_get(target):
        return Response(status_code=404)

    session_id = _get_session_id(request)

    # Build upstream headers: forward incoming, strip hop-by-hop
    upstream_headers: dict[str, str] = {}
    for k, v in request.headers.items():
        if k.lower() not in _SKIP_REQUEST_HEADERS:
            upstream_headers[k.lower()] = v
    upstream_headers["accept-encoding"] = "identity"

    # Read request body for non-GET/HEAD
    req_body = None
    if method not in ("GET", "HEAD"):
        req_body = await request.body()

    async def do_fetch():
        return await _send_upstream(
            method=method,
            target=target,
            headers=upstream_headers,
            content=req_body,
            session_id=session_id,
        )

    # Try with one retry for transient errors
    try:
        try:
            status_code, upstream_resp_headers, resp_bytes = await do_fetch()
        except httpx.HTTPError as e:
            etype = type(e).__name__
            if etype in _TRANSIENT_ERRORS:
                print(f"[gw/proxy] upstream failed, retrying: {etype}: {e}")
                await asyncio.sleep(0.12)
                status_code, upstream_resp_headers, resp_bytes = await do_fetch()
            else:
                raise
    except _GatewayReject as e:
        return JSONResponse({"error": e.message}, status_code=e.status_code)
    except Exception as e:
        etype = type(e).__name__
        msg = str(e)
        print(f"[gw/proxy] upstream error: {etype}: {msg} url={target}")
        return JSONResponse(
            {"error": msg, "type": etype, "url": target}, status_code=502
        )

    if method == "GET" and status_code == 404:
        _proxy_404_set(target)

    resp_headers: dict[str, str] = {}
    has_encoding = upstream_resp_headers.get("content-encoding")
    for h in _FORWARD_RESPONSE_HEADERS:
        v = upstream_resp_headers.get(h)
        if v:
            resp_headers[h] = v
    # Only forward content-length when no content-encoding
    if not has_encoding:
        cl = upstream_resp_headers.get("content-length")
        if cl:
            resp_headers["content-length"] = cl

    return Response(
        content=resp_bytes,
        status_code=status_code,
        headers=resp_headers,
    )


# ── App Setup ─────────────────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(_app):
    # `lifespan` works on every Starlette version; `on_shutdown=` was removed in 1.0.
    global _client
    yield
    if _client and not _client.is_closed:
        await _client.aclose()
    _client = None


app = Starlette(
    routes=[
        Route("/api/gw/fetch", handle_fetch, methods=["POST"]),
        Route("/api/gw/proxy", handle_proxy, methods=["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]),
    ],
    lifespan=lifespan,
)


def main():
    import uvicorn
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default=os.environ.get("API_GATEWAY_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=4174)
    parser.add_argument("--workers", type=int, default=1)
    args = parser.parse_args()

    print(f"[api_gateway] API gateway on {args.host}:{args.port} (workers={args.workers})")
    uvicorn.run(
        # Workers import the app by name. Import it from this directory: as
        # `scripts.server.api_gateway` it can resolve to another installed
        # top-level `scripts` package.
        "api_gateway:app",
        app_dir=str(Path(__file__).resolve().parent),
        host=args.host,
        port=args.port,
        workers=args.workers,
        log_level="warning",
    )


if __name__ == "__main__":
    main()
