"""Release checks, separate from npm test. Install Python playwright and Chrome
(or playwright install chromium), then run python tests/browser-e2e.py [B01 ...].
All credentials, upstream services, and gateway data are disposable local fixtures.
"""
import json
import os
import platform
import secrets
import socket
import subprocess
import sys
import time
from contextlib import contextmanager, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.request import ProxyHandler, build_opener

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
PREFERRED = "qwen3.8-max"
OTHER = "deepseek-flash"


class Router(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        if self.path == "/v1/models":
            self.reply({"data": [{"id": OTHER}, {"id": PREFERRED}]})
        else:
            self.reply({"total_usage": 0, "hard_limit_usd": 100})

    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = body["model"]
        self.server.calls.append(model)
        content = body.get("messages", [{}])[0].get("content", "")
        if body.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            delta = "data: " + json.dumps({"choices": [{"delta": {"role": "assistant", "content": "partial"}}]}) + "\n\n"
            if content == "R03":
                self.wfile.write(delta.encode())
                self.wfile.flush()
                return  # 省略终帧直接断开，触发 R03
            if content == "R04":
                bad = "data: " + json.dumps({"error": {"message": "upstream failed"}}) + "\n\n"
                self.wfile.write((delta + bad + "data: [DONE]\n\n").encode())
                return
            self.wfile.write(("data: " + json.dumps({
                "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110,
                          "prompt_cache_hit_tokens": 40}}) + "\n\ndata: [DONE]\n\n").encode())
            return
        if content == "R11-missing":
            usage = {"prompt_tokens": 80, "completion_tokens": 10, "total_tokens": 90}
        elif content == "R11-zero":
            usage = {"prompt_tokens": 80, "completion_tokens": 10, "total_tokens": 90,
                     "prompt_cache_hit_tokens": 0}
        else:
            usage = {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110,
                     "prompt_cache_hit_tokens": 40}
        self.reply({"model": model, "choices": [{"message": {"role": "assistant", "content": "ok"},
                                                 "finish_reason": "stop"}],
                    "usage": usage})


def write_json(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")


class Gateway:
    def __init__(self, root, router):
        self.root = root
        self.router = router
        self.router.calls = []
        self.keys = {}
        for name, policy in [("admin", {}), ("limited", {"mode": "explicit", "accounts": ["mount"]})]:
            self.keys[name] = dict(id="key-" + name, name=name, token="sk-" + secrets.token_hex(16),
                                   account_policy=policy, revoked=False, created_at="2026-01-01T00:00:00Z")
        write_json(root / "api-keys.json", {"version": 1, "keys": list(self.keys.values())})
        mount = root / "mounted"
        for directory, model in [(mount, OTHER), (root / "accounts" / "acc_demo", PREFERRED)]:
            directory.mkdir(parents=True)
            (directory / ".env").write_text("AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-fixture\n")
            write_json(directory / "config.json", {
                "config_protocol_version": "1.1",
                "models": {"aiwork-router": {"models": [{"id": model, "name": model}]}}})
            write_json(directory / "auth.json", {"name": "Demo", "enabled": True, "user_id": "fixture"})
        with socket.socket() as sock:
            sock.bind((HOST, 0))
            port = sock.getsockname()[1]
        self.url = f"http://{HOST}:{port}"
        upstream = f"http://{HOST}:{router.server_port}"
        self.env = {k: v for k, v in os.environ.items() if k.upper() in
                    ("PATH", "HOME", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE")}
        self.env.update(BIND=HOST, PORT=str(port), UPSTREAM="direct", ROUTER_BASE_URL=upstream,
                        AIWORK_BILLING_BASE_URL=upstream, DTCODER_EXTERNAL_AUTH_BASE_URL=upstream,
                        AGENTIX_STATE_DIR=str(root / "absent"), GATEWAY_DATA_DIR=str(root),
                        UPSTREAM_ACCOUNTS=json.dumps([dict(id="mount", name="Mounted", stateDir=str(mount))]),
                        STATE_PATH=str(root / "usage-state.json"), QUIET="1", LOG_LEVEL="error",
                        USAGE_BUCKETS_DEBOUNCE_MS="50")
        self.process = None

    def start(self):
        self.process = subprocess.Popen(["node", "src/api-bridge.js"], cwd=ROOT, env=self.env,
                                        stdout=subprocess.DEVNULL)
        local = build_opener(ProxyHandler({}))
        for _ in range(100):
            if self.process.poll() is not None:
                raise RuntimeError("gateway exited")
            try:
                with local.open(self.url + "/healthz", timeout=1) as response:
                    assert response.status == 200
                    return
            except OSError:
                time.sleep(.05)
        raise RuntimeError("gateway startup timed out")

    def stop(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            self.process.wait(timeout=10)
        self.process = None

    @contextmanager
    def running(self):
        self.start()
        try:
            yield
        finally:
            self.stop()

    def chat(self, page, model, key="admin", **options):
        return page.request.post(self.url + "/v1/chat/completions",
                                 headers={"Authorization": "Bearer " + self.keys[key]["token"]},
                                 data={"model": model, "messages": [{"role": "user", "content": "test"}],
                                       **options})


def tab(page, name):
    page.locator(f'[data-tab="{name}"]').click()


def card(page, name):
    return page.locator(".key-card").filter(has_text="key-" + name)


def b01(page, gw):
    tab(page, "settings")
    expect(page.get_by_role("heading", name="接入配置首选模型")).to_be_visible()
    page.select_option("#fallbackSel", PREFERRED)
    page.click("#btnSaveFallback")
    expect(page.locator("#fallbackNote")).to_contain_text("当前由本面板设置")
    page.reload()
    tab(page, "settings")
    expect(page.locator("#fallbackSel")).to_have_value(PREFERRED)
    expect(page.locator("#fallbackNote")).to_contain_text("首选模型")
    assert "自动回落" not in page.locator("body").inner_text()
    tab(page, "accounts")
    for name, expected in [("admin", PREFERRED), ("limited", OTHER)]:
        box = card(page, name)
        box.locator(".key-cfg-select").select_option("json")
        page.evaluate("navigator.clipboard.writeText('')")
        box.get_by_role("button", name="复制接入配置").click()
        expect(box.locator(".key-cfg-wrap button").first).to_be_enabled()
        expect(page.locator("#toast")).to_contain_text("已复制 JSON")
        copied = json.loads(page.evaluate("navigator.clipboard.readText()"))
        assert copied["model"] == expected and copied["api_key"] == gw.keys[name]["token"]
        print("B01 copied model", name, expected)
    assert gw.chat(page, "unknown-fixture").status == 404 and not gw.router.calls
    assert gw.chat(page, OTHER).ok and gw.router.calls == [OTHER]
    print("B01 saved preference survived reload; unknown 404 without upstream; explicit model unchanged")


def mutation(page, gw, control, endpoint, mode, answers=()):
    """Hold the real request in the browser so double-click and failure are deterministic."""
    url = gw.url + endpoint
    prompts = iter(answers * 2)
    requests = []

    def dialog(event):
        if mode == "cancel":
            event.dismiss()
        elif event.type == "prompt":
            answer = next(prompts)
            event.accept(event.default_value if answer is None else answer)
        else:
            event.accept()

    def intercept(route):
        requests.append(route)

    page.on("dialog", dialog)
    page.route(url, intercept)
    try:
        button = control()
        expect(button).to_be_enabled()
        if mode == "cancel":
            button.click()
            page.wait_for_timeout(200)
            assert not requests
            return
        # Two immediate clicks before any response. An HTML-disabled button ignores the second.
        with page.expect_request(url):
            button.evaluate("b => { b.click(); b.click(); }")
        expect(button).to_be_disabled(timeout=1500)
        assert len(requests) == 1
        route = requests[0]
        if mode in (403, 500):
            route.fulfill(status=mode, json={"error": {"message": "fixture failure"}})
            expected = "fixture failure"
        elif mode in ("offline", "lost"):
            if mode == "lost":
                assert route.fetch().ok  # The real gateway committed but the response was lost.
            route.abort()
            expected = "结果未确认"
        else:
            route.continue_()
            expected = "成功"
        expect(page.locator("#toast.on")).to_contain_text(expected)
        assert len(requests) == 1
        if mode in (403, 500, "offline"):
            expect(control()).to_be_enabled()
    finally:
        page.unroute(url, intercept)
        page.remove_listener("dialog", dialog)


def accounts(page):
    page.reload()
    tab(page, "accounts")
    expect(page.locator('tr[data-account-id="mount"]')).to_be_visible()


def b02_badge(row, action):
    expected = {"改名": "就绪", "暂停选号": "暂停选号", "恢复": "就绪",
                "禁用": "已禁用", "启用": "就绪"}
    if action in expected:
        expect(row.locator(".acct-badge")).to_have_text(expected[action])


def b02_row_state(row):
    # 排除「最近成功」相对时间列，避免跨秒重载时假失败。
    return (row.locator(".acct-name").inner_text(),
            row.locator(".acct-badge").inner_text(),
            row.locator(".acct-actions button").all_inner_texts())


def b02(page, gw):
    row = page.locator('tr[data-account-id="acc_demo"]')
    mounted = page.locator('tr[data-account-id="mount"]')
    endpoint = "/api/admin/accounts/acc_demo"
    for action, after in [("改名", "Renamed"), ("暂停选号", "恢复"), ("恢复", "暂停选号"),
                          ("禁用", "启用"), ("启用", "禁用"), ("移除", None)]:
        def control():
            return row.locator("button").filter(has_text=action)

        for mode in (403, 500, "offline", "success"):
            accounts(page)
            expect(mounted).to_contain_text("只读挂载")
            expect(mounted.locator(".acct-actions button")).to_have_count(0)
            before = b02_row_state(row)
            mutation(page, gw, control, endpoint, mode, ["Renamed"])
            if mode != "success":
                assert b02_row_state(row) == before, (action, mode, "失败后不得改变行显示状态")
        accounts(page)
        if after:
            expect(row).to_contain_text(after)
            b02_badge(row, action)
        else:
            expect(row).to_have_count(0)
        if action == "改名":
            assert gw.chat(page, PREFERRED, session_id="sticky").ok
        if action == "暂停选号":
            assert gw.chat(page, PREFERRED, session_id="sticky").ok
            assert gw.chat(page, PREFERRED, session_id="new").status == 503
        if action == "恢复":
            assert gw.chat(page, PREFERRED, session_id="sticky").ok
            assert gw.chat(page, PREFERRED, session_id="restored-new").ok
        if action == "禁用":
            assert not gw.chat(page, PREFERRED, session_id="sticky").ok
        if action == "启用":
            assert gw.chat(page, PREFERRED, session_id="enabled-new").ok
        print("B02", action, "403/500/offline/delayed retry/reload verified")


def b02_lost(page, gw):
    row = page.locator('tr[data-account-id="acc_demo"]')
    for action, after in [("改名", "Renamed"), ("暂停选号", "恢复"), ("恢复", "暂停选号"),
                          ("禁用", "启用"), ("启用", "禁用"), ("移除", None)]:
        accounts(page)
        mutation(page, gw, lambda: row.locator("button").filter(has_text=action),
                 "/api/admin/accounts/acc_demo", "lost", ["Renamed"])
        if after:
            expect(row).to_contain_text(after)
            b02_badge(row, action)
        else:
            expect(row).to_have_count(0)
        print("B02 lost response reconciled", action)


def check_key(page, gw, lost=False):
    key = "limited"
    initial = "/api/admin/keys/key-limited"
    box = card(page, key)

    def auth_status():
        return gw.chat(page, OTHER, key, session_id="existing").status

    assert auth_status() == 200
    actions = [("修改", ["Renamed", "mount"], "Renamed", 200),
               ("修改", ["Renamed", "none"], "无账号权限", 403),
               ("修改", ["StillDenied", None], "StillDenied", 403),
               ("修改", ["RenamedAgain", "mount"], "指定: mount", 200),
               ("撤销", [], "已撤销", 401)]
    before = 200
    for label, answers, after, status in actions:
        endpoint = initial + ("/revoke" if label == "撤销" else "")

        def control():
            return box.get_by_role("button", name=label, exact=True)

        for mode in (["lost"] if lost else ["cancel", 403, 500, "offline", "success"]):
            accounts(page)
            mutation(page, gw, control, endpoint, mode, answers)
            if mode in ("success", "lost"):
                expect(box).to_contain_text(after)
                assert auth_status() == status
                before = status
            else:
                assert auth_status() == before
                expect(box).not_to_contain_text(after)
        accounts(page)
        expect(box).to_contain_text(after)
        assert auth_status() == status
        assert gw.keys[key]["token"] not in box.inner_text()
        print("B03", label, after, status, "lost ACK" if lost else "cancel, 403/500/offline retry/reload")


def b03_lost(page, gw):
    check_key(page, gw, lost=True)


EVIDENCE_DIR = os.environ.get("E2E_EVIDENCE_DIR")


def shot(page, case, name):
    if not EVIDENCE_DIR:
        return
    folder = Path(EVIDENCE_DIR) / case
    folder.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(folder / (name + ".png")), full_page=True)


def wait_until(check, timeout=10):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if check():
            return
        time.sleep(.05)
    raise AssertionError("condition not reached before timeout")


def gw_api(page, gw, path, key="admin"):
    response = page.request.get(gw.url + path,
                                headers={"Authorization": "Bearer " + gw.keys[key]["token"]})
    assert response.ok, (path, response.status, response.text())
    return response.json()


def bucket_sums(gw):
    path = gw.root / "usage-buckets.json"
    rows = json.loads(path.read_text(encoding="utf-8"))["buckets"] if path.exists() else []
    return {field: sum(int(row.get(field, 0)) for row in rows)
            for field in ("req", "err", "prompt", "completion", "total", "cache_hit", "cache_miss")}


def saved_state(gw):
    path = gw.root / "usage-state.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def b04_errors_cache(page, gw):
    """R03/R04 流失败与 R11 缓存未知/实测零：日志、账本与本机累计分别核对。"""
    token = gw.keys["admin"]["token"]

    def send(content, stream=False):
        return page.request.post(gw.url + "/v1/chat/completions",
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                                 data={"model": PREFERRED, "messages": [{"role": "user", "content": content}],
                                       "stream": stream})

    # R03：正文后无终帧断流
    text = send("R03", stream=True).text()
    assert "partial" in text and "[DONE]" not in text
    # R04：错误帧后跟 [DONE]，不得被当作成功
    text = send("R04", stream=True).text()
    assert "[DONE]" not in text and '"finish_reason":"stop"' not in text
    wait_until(lambda: bucket_sums(gw)["req"] == 2 and bucket_sums(gw)["err"] == 2)
    wait_until(lambda: saved_state(gw).get("requests", 0) == 0)

    buckets = gw_api(page, gw, "/api/usage/buckets?hours=24")
    assert (buckets["requests"], buckets["errors"], buckets["total_tokens"]) == (2, 2, 0), buckets
    assert buckets["cache_hit_rate"] is None
    personal = gw_api(page, gw, "/api/usage?force=1")
    assert personal["requests"] == 0 and personal["tokens"]["total"] == 0, personal
    dashboard = gw_api(page, gw, "/api/dashboard")
    assert dashboard["local"]["requests"] == 0 and dashboard["local"]["tokens"]["total"] == 0, dashboard["local"]
    logs = gw_api(page, gw, "/api/logs")["entries"]
    assert len(logs) == 2 and all(entry["outcome"] == "stream_error" for entry in logs), logs
    print("B04 R03/R04: log stream_error x2, ledger (2,2), personal requests 0, dashboard local 0")

    tab(page, "logs")
    expect(page.locator("#logRows tr")).to_have_count(2)
    rows = page.locator("#logRows tr")
    for index in range(2):
        cells = rows.nth(index).locator("td")
        assert cells.nth(3).inner_text() == "流中断"
        assert cells.nth(6).inner_text() == "—"
    tab(page, "usage")
    expect(page.locator("#kpiRequests")).to_have_text("2")
    expect(page.locator("#kpiFailRate")).to_have_text("100.0%")
    expect(page.locator("#kpiPrompt")).to_have_text("0")
    expect(page.locator("#kpiCompletion")).to_have_text("0")
    expect(page.locator("#kpiCacheHit")).to_have_text("—")
    shot(page, "B04-errors", "usage-after-stream-errors")

    # R11 缺失：输入 80，无任何缓存字段
    assert send("R11-missing").ok
    buckets = gw_api(page, gw, "/api/usage/buckets?hours=24")
    assert (buckets["requests"], buckets["errors"], buckets["prompt_tokens"], buckets["completion_tokens"],
            buckets["total_tokens"]) == (3, 2, 80, 10, 90), buckets
    assert (buckets["cache_hit"], buckets["cache_miss"], buckets["cache_hit_rate"]) == (0, 0, None), buckets
    logs = gw_api(page, gw, "/api/logs")["entries"]
    assert logs[0]["cached_tokens"] is None and logs[0]["prompt_tokens"] == 80, logs[0]
    assert logs[0]["outcome"] == "success"
    personal = gw_api(page, gw, "/api/usage?force=1")
    assert personal["requests"] == 1 and personal["tokens"] == {
        "input": 80, "output": 10, "total": 90, "cached": 0}, personal

    tab(page, "logs")
    page.locator("#btnLogRefresh").click()
    expect(page.locator("#logRows tr")).to_have_count(3)
    newest = page.locator("#logRows tr").first.locator("td")
    assert newest.nth(3).inner_text() == "成功"
    assert newest.nth(5).inner_text() == "90 (80/10)"
    assert newest.nth(6).inner_text() == "—"
    tab(page, "usage")
    expect(page.locator("#kpiRequests")).to_have_text("3")
    expect(page.locator("#kpiPrompt")).to_have_text("80")
    expect(page.locator("#kpiCompletion")).to_have_text("10")
    expect(page.locator("#kpiCacheHit")).to_have_text("—")
    shot(page, "B04-errors", "usage-cache-missing-dash")
    print("B04 R11 missing: log cache -, page cache rate -, API null; ledger (3,2,90)")

    # R11 实测零：输入 80，prompt_cache_hit_tokens=0
    assert send("R11-zero").ok
    buckets = gw_api(page, gw, "/api/usage/buckets?hours=24")
    assert (buckets["requests"], buckets["errors"], buckets["prompt_tokens"], buckets["completion_tokens"],
            buckets["total_tokens"]) == (4, 2, 160, 20, 180), buckets
    assert (buckets["cache_hit"], buckets["cache_miss"], buckets["cache_hit_rate"]) == (0, 80, 0), buckets
    logs = gw_api(page, gw, "/api/logs")["entries"]
    assert logs[0]["cached_tokens"] == 0 and logs[0]["prompt_tokens"] == 80, logs[0]

    tab(page, "logs")
    page.locator("#btnLogRefresh").click()
    expect(page.locator("#logRows tr")).to_have_count(4)
    rows = page.locator("#logRows tr")
    zero_cells = rows.nth(0).locator("td")
    assert zero_cells.nth(3).inner_text() == "成功"
    assert zero_cells.nth(5).inner_text() == "90 (80/10)"
    assert zero_cells.nth(6).inner_text() == "0/80"
    missing_cells = rows.nth(1).locator("td")
    assert missing_cells.nth(6).inner_text() == "—"
    assert rows.nth(2).locator("td").nth(3).inner_text() == "流中断"
    assert rows.nth(3).locator("td").nth(3).inner_text() == "流中断"
    tab(page, "usage")
    expect(page.locator("#kpiRequests")).to_have_text("4")
    expect(page.locator("#kpiFailRate")).to_have_text("50.0%")
    expect(page.locator("#kpiPrompt")).to_have_text("160")
    expect(page.locator("#kpiCompletion")).to_have_text("20")
    expect(page.locator("#kpiCacheHit")).to_have_text("0.0%")
    assert gw_api(page, gw, "/api/usage/buckets?hours=24")["cache_hit_rate"] == 0
    shot(page, "B04-errors", "usage-cache-zero-rate")
    print("B04 R11 zero: log cache 0/80, page cache rate 0.0%, API 0; ledger (4,2,180)")

    # 等本机累计与账本都落盘后重启，验证持久化口径
    wait_until(lambda: bucket_sums(gw) == {
        "req": 4, "err": 2, "prompt": 160, "completion": 20, "total": 180,
        "cache_hit": 0, "cache_miss": 80})
    wait_until(lambda: saved_state(gw).get("requests") == 2
               and saved_state(gw).get("tokens", {}).get("total") == 180)
    gw.stop()
    gw.start()
    page.reload()
    personal = gw_api(page, gw, "/api/usage?force=1")
    assert personal["requests"] == 2 and personal["tokens"]["input"] == 160 \
        and personal["tokens"]["output"] == 20 and personal["tokens"]["total"] == 180, personal
    dashboard = gw_api(page, gw, "/api/dashboard")
    assert dashboard["local"]["requests"] == 2 and dashboard["local"]["tokens"]["total"] == 180
    buckets = gw_api(page, gw, "/api/usage/buckets?hours=24")
    assert (buckets["requests"], buckets["errors"], buckets["total_tokens"]) == (4, 2, 180)
    assert buckets["cache_hit_rate"] == 0
    assert gw_api(page, gw, "/api/logs")["entries"] == [], "重启后不要求保留内存日志"
    tab(page, "usage")
    expect(page.locator("#kpiRequests")).to_have_text("4")
    expect(page.locator("#kpiCacheHit")).to_have_text("0.0%")
    tab(page, "logs")
    expect(page.locator("#logRows")).to_contain_text("还没有代理调用记录")
    shot(page, "B04-errors", "after-restart")
    print("B04 errors/cache restart: ledger 4/2/180 cache 0.0% preserved; state 2/180; memory logs cleared")


def b04_personal_reset(page, gw):
    """干净实例产生 R08 三笔成功样本（各 100/10/40），重启核对个人累计后由页面重置。"""
    token = gw.keys["admin"]["token"]
    for index in range(3):
        response = page.request.post(gw.url + "/v1/chat/completions",
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                                     data={"model": OTHER, "session_id": "b04-personal",
                                           "messages": [{"role": "user", "content": "R08-%d" % index}]})
        assert response.ok, response.text()

    buckets = gw_api(page, gw, "/api/usage/buckets?hours=24")
    assert (buckets["requests"], buckets["errors"], buckets["prompt_tokens"], buckets["completion_tokens"],
            buckets["total_tokens"]) == (3, 0, 300, 30, 330), buckets
    assert (buckets["cache_hit"], buckets["cache_miss"]) == (120, 180), buckets
    assert abs(buckets["cache_hit_rate"] - 0.4) < 1e-9
    personal = gw_api(page, gw, "/api/usage?force=1")
    assert personal["requests"] == 3 and personal["tokens"] == {
        "input": 300, "output": 30, "total": 330, "cached": 120}, personal
    dashboard = gw_api(page, gw, "/api/dashboard")
    assert dashboard["local"]["requests"] == 3 and dashboard["local"]["tokens"]["total"] == 330, dashboard["local"]

    tab(page, "usage")
    expect(page.locator("#kpiRequests")).to_have_text("3")
    expect(page.locator("#kpiFailRate")).to_have_text("0.0%")
    expect(page.locator("#kpiPrompt")).to_have_text("300")
    expect(page.locator("#kpiCompletion")).to_have_text("30")
    expect(page.locator("#kpiCacheHit")).to_have_text("40.0%")
    expect(page.locator("#usageModelTable tbody")).to_contain_text(OTHER)
    expect(page.locator("#usageModelTable tbody")).to_contain_text("330")
    expect(page.locator("#sessions")).to_contain_text("3 轮")
    expect(page.locator("#sessions")).to_contain_text("330 tok")
    tab(page, "accounts")
    expect(card(page, "admin")).to_contain_text("请求: 3 次")
    shot(page, "B04-personal", "usage-before-restart")
    print("B04 R08: ledger 3/0 300+30=330 hit 120/180 40.0%; personal 3/330/300/30/120; card 请求 3 次")

    wait_until(lambda: bucket_sums(gw) == {
        "req": 3, "err": 0, "prompt": 300, "completion": 30, "total": 330,
        "cache_hit": 120, "cache_miss": 180})
    wait_until(lambda: saved_state(gw).get("requests") == 3
               and saved_state(gw).get("tokens", {}).get("total") == 330)
    gw.stop()
    gw.start()
    page.reload()
    personal = gw_api(page, gw, "/api/usage?force=1")
    assert personal["requests"] == 3 and personal["tokens"] == {
        "input": 300, "output": 30, "total": 330, "cached": 120}, personal
    buckets = gw_api(page, gw, "/api/usage/buckets?hours=24")
    assert (buckets["requests"], buckets["total_tokens"]) == (3, 330)
    dashboard = gw_api(page, gw, "/api/dashboard")
    assert dashboard["local"]["requests"] == 3 and dashboard["local"]["tokens"]["total"] == 330
    assert gw_api(page, gw, "/api/logs")["entries"] == []
    tab(page, "usage")
    expect(page.locator("#kpiRequests")).to_have_text("3")
    expect(page.locator("#kpiPrompt")).to_have_text("300")
    expect(page.locator("#kpiCompletion")).to_have_text("30")
    expect(page.locator("#kpiCacheHit")).to_have_text("40.0%")
    expect(page.locator("#sessions")).to_contain_text("3 轮")
    expect(page.locator("#sessions")).to_contain_text("330 tok")
    tab(page, "accounts")
    expect(card(page, "admin")).to_contain_text("请求: 3 次")
    tab(page, "usage")
    shot(page, "B04-personal", "usage-after-restart")
    print("B04 R08 restart: personal 3/330 (300/30/120) and ledger 3/330 preserved")

    page.once("dialog", lambda dialog: dialog.accept())
    page.locator("#btnReset").click()
    expect(page.locator("#sessNote")).to_have_text("还没有会话记录")
    wait_until(lambda: gw_api(page, gw, "/api/usage?force=1")["requests"] == 0)
    personal = gw_api(page, gw, "/api/usage?force=1")
    assert personal["requests"] == 0 and personal["tokens"]["total"] == 0, personal
    dashboard = gw_api(page, gw, "/api/dashboard")
    assert dashboard["local"]["requests"] == 0 and dashboard["local"]["tokens"]["total"] == 0
    buckets = gw_api(page, gw, "/api/usage/buckets?hours=24")
    assert (buckets["requests"], buckets["total_tokens"]) == (3, 330), "重置不得清空账本"
    page.reload()
    tab(page, "usage")
    expect(page.locator("#kpiRequests")).to_have_text("3")  # 用量页是账本口径，重置只清本机累计
    expect(page.locator("#sessNote")).to_have_text("还没有会话记录")
    tab(page, "accounts")
    expect(card(page, "admin")).to_contain_text("请求: 0 次")
    shot(page, "B04-personal", "after-reset")
    wait_until(lambda: saved_state(gw).get("requests") == 0
               and saved_state(gw).get("tokens", {}).get("total") == 0)
    print("B04 reset: personal 0/0 and card 0 次; ledger still 3/330")


CASES = {"B01": [b01], "B02": [b02, b02_lost], "B03": [check_key, b03_lost],
         "B04": [b04_errors_cache, b04_personal_reset]}


def main():
    if not __debug__:
        raise RuntimeError("Do not disable assertions")
    with sync_playwright() as engine, ThreadingHTTPServer((HOST, 0), Router) as router, ExitStack() as cleanup:
        Thread(target=router.serve_forever, daemon=True).start()
        cleanup.callback(router.shutdown)
        browser = engine.chromium.launch(channel=os.environ.get("BROWSER_CHANNEL") or None)
        print(platform.system(), platform.release(), "Chromium", browser.version)
        for name in sys.argv[1:] or CASES:
            print(name, "start")
            for case in CASES[name]:
                with TemporaryDirectory() as temp:
                    gw = Gateway(Path(temp), router)
                    with gw.running():
                        page = browser.new_page(permissions=["clipboard-read", "clipboard-write"])
                        page.set_default_timeout(5000)
                        errors = []
                        page.on("pageerror", lambda err: errors.append(err.name))
                        page.on("console", lambda msg: errors.append(msg.type) if msg.type == "error"
                                and not msg.location["url"].startswith(("https://cdn.jsdelivr.net/", gw.url + "/api/admin/accounts/acc_demo", gw.url + "/api/admin/keys/key-limited")) else None)
                        # Exercise the documented offline chart fallback without external requests.
                        page.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
                        page.add_init_script("localStorage.setItem('aw_api_key'," +
                                             json.dumps(gw.keys["admin"]["token"]) + ")")
                        page.goto(gw.url)
                        case(page, gw)
                        assert not errors, errors
                        page.context.close()
                        print(name, "PASS")

        browser.close()


if __name__ == "__main__":
    main()
