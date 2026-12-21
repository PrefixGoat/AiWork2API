"""浏览器回归：设置页「软件更新」区块、即时开关、纯文本更新说明与仪表盘徽标（工单 01）。

运行：py -3.13 tests/test-update-ui.py
不访问真实 GitHub：更新源指向测试进程内的本地模拟 Releases 服务。
"""
import importlib.util
import json
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.request import ProxyHandler, Request, build_opener

from playwright.sync_api import expect, sync_playwright

_spec = importlib.util.spec_from_file_location("browser_e2e", Path(__file__).with_name("browser-e2e.py"))
_e2e = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_e2e)
HOST, Router, Gateway = _e2e.HOST, _e2e.Router, _e2e.Gateway

REPO = "TestOwner/TestRepo"
XSS_NOTES = (
    "本次更新：\n"
    "- 修复检查与展示问题\n"
    "- 说明里的 <b>粗体</b> 与 <img src=x onerror=\"window.__updateXss=1\"> 必须按纯文本显示\n"
    "- 还有 <script>window.__updateXss=2</script> 不执行"
)


class ReleaseSource:
    """本地模拟 GitHub Releases 列表（只认 /repos/<owner>/<repo>/releases）。"""

    def __init__(self):
        self.releases = []
        self.etag = '"ui-etag-1"'
        self.fail_status = 200
        self.delay_ms = 0
        self.hold_event = None
        self.requests = []
        source = self

        class ReleasesHandler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                source.requests.append({"path": self.path, "headers": dict(self.headers)})
                if self.path != f"/repos/{REPO}/releases":
                    self.send_response(404)
                    self.end_headers()
                    return
                if source.fail_status != 200:
                    body = json.dumps({"message": "simulated failure"}).encode("utf-8")
                    self.send_response(source.fail_status)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if source.hold_event is not None:
                    # 事件门控：测试显式放行前保持检查在途，不依赖固定延迟（慢机也不假失败）
                    source.hold_event.wait(timeout=120)
                elif source.delay_ms > 0:
                    time.sleep(source.delay_ms / 1000.0)
                if source.etag and self.headers.get("If-None-Match") == source.etag:
                    self.send_response(304)
                    self.send_header("ETag", source.etag)
                    self.end_headers()
                    return
                body = json.dumps(source.releases, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                if source.etag:
                    self.send_header("ETag", source.etag)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer((HOST, 0), ReleasesHandler)
        self.base = f"http://{HOST}:{self.server.server_port}"
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def set_releases(self, releases, etag):
        self.releases = releases
        self.etag = etag

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def gateway_json(gw, path, token, method="GET", body=None):
    opener = build_opener(ProxyHandler({}))
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Authorization": "Bearer " + token}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = Request(gw.url + path, data=data, headers=headers, method=method)
    with opener.open(req, timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


def wait_status(gw, token, predicate, label, timeout=8):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = gateway_json(gw, "/api/update/status", token)
        if predicate(last):
            return last
        time.sleep(0.05)
    raise AssertionError(f"等待超时：{label}，最后状态：{last}")


def settings_view(page):
    return page.locator('section[data-view="settings"]')


def tab(page, name):
    page.locator(f'[data-tab="{name}"]').click()


def main():
    release_source = ReleaseSource()
    release_source.set_releases([
        {
            "tag_name": "v1.3.2",
            "draft": True,
            "body": "draft 不应展示",
        },
        {
            "tag_name": "v1.3.1",
            "prerelease": False,
            "draft": False,
            "body": XSS_NOTES,
            "html_url": f"https://github.com/{REPO}/releases/tag/v1.3.1",
            "published_at": "2026-12-19T10:00:00Z",
        },
    ], '"ui-etag-1"')
    # 用事件门控让首次自动检查保持在进行中，直到验证完「检查中」状态与控制台提示后再放行
    release_source.hold_event = threading.Event()
    with sync_playwright() as engine, TemporaryDirectory() as temp:
        router = ThreadingHTTPServer((HOST, 0), Router)
        Thread(target=router.serve_forever, daemon=True).start()
        gw = Gateway(Path(temp), router)
        gw.env.update({
            "UPDATE_SOURCE_API_BASE": release_source.base,
            "UPDATE_SOURCE_DOWNLOAD_BASE": release_source.base,
            "UPDATE_SOURCE_REPO": REPO,
            "UPDATE_CHECK_STARTUP_DELAY_MS": "30",
            "UPDATE_CHECK_INTERVAL_MS": "3600000",
            "UPDATE_CHECK_MIN_INTERVAL_MS": "0",
            "UPDATE_CHECK_TIMEOUT_MS": "120000",
            "UPDATE_DOWNLOAD_TIMEOUT_MS": "2000",
        })
        admin_token = gw.keys["admin"]["token"]
        browser = engine.chromium.launch()
        ctx = None
        ctx2 = None
        try:
            with gw.running():
                # 检查进行中：状态接口暴露 checking=true
                checking_status = wait_status(gw, admin_token,
                                              lambda s: s.get("checking") is True,
                                              "启动后自动检查进行中")
                assert checking_status["checking"] is True, checking_status

                ctx = browser.new_context()
                page = ctx.new_page()
                page.set_default_timeout(5000)
                errors = []
                page.on("pageerror", lambda err: errors.append(err.name))
                page.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
                page.add_init_script("window.__updateXss = 0;")
                page.add_init_script("localStorage.setItem('aw_api_key'," + json.dumps(admin_token) + ")")
                page.goto(gw.url)

                # 自动检查进行中，控制台更新区显示「正在检查更新…」而非静默
                expect(page.locator("#updStatusText")).to_contain_text("正在检查更新", timeout=4000)
                expect(page.locator("#updCheckNow")).to_have_text("检查中…")

                # 放行门控的首次自动检查，验证其发现 v1.3.1（忽略 draft）并恢复 checking=false
                release_source.hold_event.set()
                release_source.hold_event = None
                status = wait_status(gw, admin_token,
                                     lambda s: s.get("latestVersion") == "1.3.1" and s.get("checking") is False,
                                     "启动后首次自动检查完成")
                release_source.delay_ms = 0
                assert status["currentVersion"] == "1.3.0", status
                assert status["updateAvailable"] is True, status
                assert release_source.requests, "自动检查应访问本地更新源"
                first_req = release_source.requests[0]
                assert first_req["path"] == f"/repos/{REPO}/releases", first_req
                assert "Authorization" not in first_req["headers"], "检查请求不得携带凭据"

                # 发现新版本弹窗：每个浏览器每版本只自动弹一次；关闭后徽标仍常驻
                modal = page.locator("#updateModal")
                expect(modal).to_be_visible()
                expect(page.locator("#updateModalTitle")).to_have_text("发现新版本 v1.3.1")
                expect(page.locator("#updateModalNotes")).to_contain_text("修复检查与展示问题")
                page.locator("#updateModalLater").click()
                expect(modal).to_be_hidden()

                # ---- 仪表盘头部可点击徽标 ----
                badge = page.locator("#dashUpdateBadge")
                expect(badge).to_be_visible()
                expect(badge).to_contain_text("有新版本 v1.3.1")
                assert badge.evaluate("el => el.tagName") == "BUTTON", "徽标应可点击"
                badge.click()

                # 点徽标跳到设置视图的软件更新区块
                expect(settings_view(page)).to_be_visible()
                section = page.locator("#updateSection")
                expect(section).to_be_visible()
                expect(section.get_by_role("heading", name="软件更新")).to_be_visible()
                expect(page.locator("#updCurrentVersion")).to_have_text("v1.3.0")
                expect(page.locator("#updLatestVersion")).to_have_text("v1.3.1")
                expect(page.locator("#updCheckedAt")).not_to_have_text("尚未检查")
                expect(page.locator("#updStatusText")).to_contain_text("发现新版本 v1.3.1")
                expect(page.locator("#updError")).to_be_hidden()

                # ---- 更新说明按纯文本安全渲染 ----
                notes = page.locator("#updNotes")
                expect(notes).to_be_visible()
                notes_text = notes.text_content()
                assert "<img src=x onerror=" in notes_text, "更新说明应原样显示标签文本"
                assert "<script>window.__updateXss=2</script>" in notes_text
                assert notes.locator("img").count() == 0, "更新说明不得生成 img 元素"
                assert notes.locator("b").count() == 0, "更新说明不得把标签解析为 HTML"
                assert notes.locator("script").count() == 0, "更新说明不得插入脚本元素"
                assert page.evaluate("window.__updateXss") == 0, "更新说明中的脚本不得执行"
                link = page.locator("#updReleaseLink")
                expect(link).to_be_visible()
                assert link.get_attribute("href") == f"https://github.com/{REPO}/releases/tag/v1.3.1"

                # ---- 自动检查开关：单独即时保存，不点页面底部「保存设置」 ----
                toggle = page.locator("#updAutoCheck")
                expect(toggle).to_be_checked()
                toggle.uncheck()
                expect(page.locator("#updToggleMsg")).to_contain_text("已保存")
                expect(page.locator("#updToggleMsg")).to_contain_text("自动检查已关闭")
                cfg_path = Path(temp) / "gateway-config.json"
                deadline = time.time() + 3
                cfg = None
                while time.time() < deadline:
                    if cfg_path.exists():
                        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
                        if cfg.get("update_check_enabled") is False:
                            break
                    time.sleep(0.05)
                assert cfg and cfg.get("update_check_enabled") is False, f"开关应立即落盘：{cfg}"
                assert cfg.get("max_concurrency_per_account") == 10, "单键保存不得改动其他设置默认值"

                # 同浏览器刷新后仍为关闭
                page.reload()
                tab(page, "settings")
                expect(page.locator("#updAutoCheck")).not_to_be_checked()
                expect(page.locator("#updCurrentVersion")).to_have_text("v1.3.0")

                # 跨浏览器（新上下文）与服务端一致
                ctx2 = browser.new_context()
                page2 = ctx2.new_page()
                page2.set_default_timeout(5000)
                errors2 = []
                page2.on("pageerror", lambda err: errors2.append(err.name))
                page2.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
                page2.add_init_script("window.__updateXss = 0;")
                page2.add_init_script("localStorage.setItem('aw_api_key'," + json.dumps(admin_token) + ")")
                page2.goto(gw.url)
                tab(page2, "settings")
                expect(page2.locator("#updAutoCheck")).not_to_be_checked()

                # ---- 关闭自动检查后，手动「立即检查」仍可用 ----
                release_source.set_releases([{
                    "tag_name": "v1.3.2",
                    "draft": False,
                    "prerelease": False,
                    "body": "手动检查发现的新版本\n<script>window.__updateXss=3</script>",
                    "html_url": f"https://github.com/{REPO}/releases/tag/v1.3.2",
                    "published_at": "2026-12-20T08:00:00Z",
                }], '"ui-etag-2"')
                page2.locator("#updCheckNow").click()
                expect(page2.locator("#updLatestVersion")).to_have_text("v1.3.2")
                expect(page2.locator("#updStatusText")).to_contain_text("发现新版本 v1.3.2")
                expect(page2.locator("#updCheckMsg")).to_contain_text("检查完成")
                assert page2.evaluate("window.__updateXss") == 0, "手动检查后的说明同样不得执行脚本"
                expect(page2.locator("#updAutoCheck")).not_to_be_checked()

                # 检查失败只在更新区显示原因与时间，并保留上次成功结果
                release_source.fail_status = 500
                page2.locator("#updCheckNow").click()
                expect(page2.locator("#updError")).to_be_visible()
                expect(page2.locator("#updError")).to_contain_text("上次检查失败")
                expect(page2.locator("#updError")).to_contain_text("HTTP 500")
                expect(page2.locator("#updLatestVersion")).to_have_text("v1.3.2")
                expect(page2.locator("#updStatusText")).to_contain_text("发现新版本 v1.3.2")
                expect(page2.locator("#updCheckMsg")).to_contain_text("本次检查未成功")
                release_source.fail_status = 200

                # 重新打开开关也即时保存
                page2.locator("#updAutoCheck").check()
                expect(page2.locator("#updToggleMsg")).to_contain_text("已保存")
                expect(page2.locator("#updToggleMsg")).to_contain_text("自动检查已开启")
                cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
                assert cfg.get("update_check_enabled") is True, cfg

                # ---- API Key 部署轮换密钥：401 后重新输入有效 Key 必须恢复更新状态轮询 ----
                # 未设 ADMIN_PASSWORD 时适配器的管理权限跟随调用凭据；旧 Key 失效后 15s/visibilitychange
                # 触发 401 会进入既有密钥闸门，补录新 Key 后不能永久卡在 updateAuthExpired 短路状态。
                if page2.locator("#updateModal.open").count():
                    page2.locator("#updateModalLater").click()
                    expect(page2.locator("#updateModal")).not_to_have_class("open", timeout=3000)
                status_codes = []
                page2.on("response", lambda resp: status_codes.append(resp.status)
                         if "/api/update/status" in resp.url else None)
                gw.stop()
                keys_doc = json.loads((gw.root / "api-keys.json").read_text(encoding="utf-8"))
                new_admin_token = "sk-" + secrets.token_hex(16)
                for item in keys_doc.get("keys", []):
                    if item.get("id") == "key-admin":
                        item["token"] = new_admin_token
                (gw.root / "api-keys.json").write_text(json.dumps(keys_doc), encoding="utf-8")
                gw.keys["admin"]["token"] = new_admin_token
                gw.start()
                page2.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
                page2.wait_for_selector("#keyGate.open", timeout=8000)
                reauth_resp_after = len(status_codes)
                page2.locator("#gateInput").fill(new_admin_token)
                page2.locator("#gateBtn").click()
                expect(page2.locator("#keyGate")).not_to_have_class(re.compile(r".*\bopen\b.*"), timeout=8000)
                # 补录有效 Key 后状态加载恢复（不再被 updateAuthExpired && !ADMIN_TOKEN 永久拦截）
                page2.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
                deadline = time.time() + 6
                while time.time() < deadline and 200 not in status_codes[reauth_resp_after:]:
                    page2.wait_for_timeout(100)
                assert 200 in status_codes[reauth_resp_after:], (
                    f"API Key 重新认证后更新状态应恢复成功响应，实际：{status_codes[reauth_resp_after:]}"
                )
                expect(page2.locator("#updLatestVersion")).to_have_text("v1.3.2")
                assert page2.evaluate("localStorage.getItem('aw_api_key')") == new_admin_token

                assert not errors, errors
                assert not errors2, errors2
                print("✓ 浏览器验收：徽标跳转 / 软件更新区块 / 纯文本说明安全 / 开关即时保存与跨浏览器一致 / 关闭后手动检查可用")
        finally:
            if ctx is not None:
                ctx.close()
            if ctx2 is not None:
                ctx2.close()
            browser.close()
            if release_source.hold_event is not None:
                release_source.hold_event.set()
            release_source.close()
            router.shutdown()
            router.server_close()


if __name__ == "__main__":
    main()
