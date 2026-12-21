"""浏览器回归：源码包自动/手动准备、状态展示、失败可重试与发现新版本弹窗（工单 02）。

运行：py -3.13 tests/test-update-download-ui.py
不访问真实 GitHub：更新源与源码包下载都指向测试进程内的本地模拟服务。
"""

import gzip
import importlib.util
import io
import json
import os
import tarfile
import threading
import time
from datetime import datetime, timezone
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


def make_source_archive(version):
    """生成合法的官方源码包结构：顶层目录 + package.json / Dockerfile / src / scripts。"""
    root = f"AiWork2API-{version}"
    files = {
        f"{root}/package.json": json.dumps({"name": "aiwork-gateway", "version": version}).encode("utf-8"),
        f"{root}/Dockerfile": b"FROM node:22\nCOPY package.json /app/package.json\n",
        f"{root}/src/api-bridge.js": b"'use strict';\n// fixture bridge\n",
        f"{root}/scripts/check-syntax.js": b"'use strict';\n// fixture script\n",
    }
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            info.mode = 0o644
            tar.addfile(info, io.BytesIO(data))
    return gzip.compress(raw.getvalue())


def xss_notes(label):
    return (
        f"{label}\n"
        f"- 修复更新包准备与展示问题\n"
        f"- 说明里的 <b>粗体</b> 与 <img src=x onerror=\"window.__updateXss=1\"> 必须按纯文本显示\n"
        f"- 还有 <script>window.__updateXss=2</script> 不执行"
    )


class UpdateSource:
    """本地模拟 GitHub Releases 列表与源码包下载服务。"""

    def __init__(self):
        self.releases = []
        self.etag = '"dl-ui-etag-1"'
        self.archives = {}
        self.archive_requests = []
        self.hold_events = []

        source = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                path = self.path.split("?")[0]
                if path == f"/repos/{REPO}/releases":
                    if self.headers.get("If-None-Match") == source.etag:
                        self.send_response(304)
                        self.send_header("ETag", source.etag)
                        self.end_headers()
                        return
                    body = json.dumps(source.releases, ensure_ascii=False).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("ETag", source.etag)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                prefix = f"/{REPO}/archive/refs/tags/"
                if path.startswith(prefix) and path.endswith(".tar.gz"):
                    tag = path[len(prefix):-len(".tar.gz")]
                    source.archive_requests.append({"path": path, "headers": dict(self.headers)})
                    entry = source.archives.get(tag)
                    if entry is None:
                        body = json.dumps({"message": "archive not found"}).encode("utf-8")
                        self.send_response(404)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    if entry.get("hold") is not None:
                        # 事件门控：测试显式放行前保持下载在途，慢机也不会错过下载中状态
                        entry["hold"].wait(timeout=120)
                    elif entry.get("delay_ms"):
                        time.sleep(entry["delay_ms"] / 1000.0)
                    if entry.get("status", 200) != 200:
                        self.send_response(entry["status"])
                        self.end_headers()
                        return
                    body = entry["body"]
                    self.send_response(200)
                    self.send_header("Content-Type", "application/gzip")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        self.server = ThreadingHTTPServer((HOST, 0), Handler)
        self.base = f"http://{HOST}:{self.server.server_port}"
        Thread(target=self.server.serve_forever, daemon=True).start()

    def set_releases(self, version, notes):
        self.etag = f'"dl-ui-etag-{version}-{time.time_ns()}"'
        self.releases = [{
            "tag_name": f"v{version}",
            "draft": False,
            "prerelease": False,
            "body": notes,
            "html_url": f"https://github.com/{REPO}/releases/tag/v{version}",
            "published_at": "2026-12-20T08:00:00Z",
        }]

    def set_archive(self, tag, body, delay_ms=0, status=200, hold=None):
        self.archives[tag] = {"body": body, "delay_ms": delay_ms, "status": status, "hold": hold}
        if hold is not None:
            self.hold_events.append(hold)

    def close(self):
        for ev in self.hold_events:
            ev.set()
        self.server.shutdown()
        self.server.server_close()


def api_call(gw, method, path, token, body=None):
    opener = build_opener(ProxyHandler({}))
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Authorization": "Bearer " + token}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = Request(gw.url + path, data=data, headers=headers, method=method)
    with opener.open(req, timeout=15) as response:
        return response.status, json.loads(response.read().decode("utf-8"))


def wait_status(gw, token, predicate, label, timeout=8):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            _, last = api_call(gw, "GET", "/api/update/status", token)
        except Exception as exc:  # noqa: BLE001
            last = {"error": str(exc)}
        if predicate(last):
            return last
        time.sleep(0.05)
    raise AssertionError(f"等待超时：{label}，最后状态：{last}")


def tab(page, name):
    page.locator(f'[data-tab="{name}"]').click()


def write_executor_heartbeat(data_dir, online=True):
    """模拟执行器状态文件：应用/回退降级场景使用；下载准备只操作数据卷、不要求执行器在线。"""
    path = Path(data_dir) / "update-executor.json"
    heartbeat_at = (
        datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        if online else "2020-01-01T00:00:00.000Z"
    )
    state = {
        "schemaVersion": 1,
        "heartbeatAt": heartbeat_at,
        "pid": 99999,
        "containerName": "aiwork",
        "operation": None,
        "currentVersion": None,
        "currentImage": None,
        "currentImageId": None,
        "previousVersion": None,
        "previousImage": None,
        "previousImageId": None,
        "whatsNew": None,
        "handledRequestIds": [],
    }
    tmp = path.with_name(path.name + f".tmp-{time.time_ns()}")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    for attempt in range(40):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 39:
                raise
            time.sleep(0.01)


def open_page(browser, gw, token):
    ctx = browser.new_context()
    page = ctx.new_page()
    page.set_default_timeout(8000)
    errors = []
    page.on("pageerror", lambda err: errors.append(err.name))
    page.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
    page.add_init_script("window.__updateXss = 0;")
    page.add_init_script("localStorage.setItem('aw_api_key'," + json.dumps(token) + ")")
    page.goto(gw.url)
    return ctx, page, errors


def assert_notes_safe(locator, xss_page, label):
    text = locator.text_content()
    assert "<img src=x onerror=" in text, f"{label}: 更新说明应原样显示标签文本"
    assert "<script>window.__updateXss=2</script>" in text
    assert locator.locator("img").count() == 0, f"{label}: 不得生成 img 元素"
    assert locator.locator("b").count() == 0, f"{label}: 不得把标签解析为 HTML"
    assert locator.locator("script").count() == 0, f"{label}: 不得插入脚本元素"
    assert xss_page.evaluate("window.__updateXss") == 0, f"{label}: 说明中的脚本不得执行"


def main():
    source = UpdateSource()
    with sync_playwright() as engine, TemporaryDirectory() as temp:
        data_dir = Path(temp)
        router = ThreadingHTTPServer((HOST, 0), Router)
        Thread(target=router.serve_forever, daemon=True).start()
        gw = Gateway(data_dir, router)
        gw.env.update({
            "UPDATE_SOURCE_API_BASE": source.base,
            "UPDATE_SOURCE_DOWNLOAD_BASE": source.base,
            "UPDATE_SOURCE_REPO": REPO,
            "UPDATE_CHECK_ENABLED": "0",
            "UPDATE_CHECK_STARTUP_DELAY_MS": "30",
            "UPDATE_CHECK_INTERVAL_MS": "3600000",
            "UPDATE_CHECK_MIN_INTERVAL_MS": "0",
            "UPDATE_CHECK_TIMEOUT_MS": "2000",
            "UPDATE_DOWNLOAD_TIMEOUT_MS": "60000",
            "UPDATE_EXECUTOR_OFFLINE_MS": "60000",
        })
        token = gw.keys["admin"]["token"]
        browser = engine.chromium.launch()
        ctx_a = ctx_b = page_a = page_b = None
        try:
            with gw.running():
                # ============ 场景 A：开关关闭 → 手动检查 / 手动准备 / 失败重试 ============
                source.set_releases("1.3.1", xss_notes("准备更新 v1.3.1"))
                hold_v131 = threading.Event()
                source.set_archive("v1.3.1", make_source_archive("1.3.1"), hold=hold_v131)

                ctx_a, page_a, errors_a = open_page(browser, gw, token)
                tab(page_a, "settings")
                section = page_a.locator("#updateSection")
                expect(section).to_be_visible()
                expect(page_a.locator("#updateModal")).to_be_hidden()
                expect(page_a.locator("#updDownloadBtn")).to_be_hidden()
                expect(page_a.locator("#updShowNotice")).to_be_hidden()
                expect(page_a.locator("#updStatusText")).to_contain_text("尚未检查")

                # 手动检查发现 v1.3.1：开关关闭不自动下载、不自动弹窗
                page_a.locator("#updCheckNow").click()
                expect(page_a.locator("#updLatestVersion")).to_have_text("v1.3.1")
                expect(page_a.locator("#updStatusText")).to_contain_text("发现新版本 v1.3.1")
                expect(page_a.locator("#updStatusText")).to_contain_text("尚未准备更新包")
                expect(page_a.locator("#updateModal")).to_be_hidden()
                expect(page_a.locator("#updDownloadError")).to_be_hidden()
                btn = page_a.locator("#updDownloadBtn")
                expect(btn).to_be_visible()
                expect(btn).to_be_enabled()
                expect(btn).to_have_text("下载更新")
                expect(page_a.locator("#updShowNotice")).to_be_visible()
                assert source.archive_requests == [], "关闭自动检查时手动检查不应自动下载"
                assert_notes_safe(page_a.locator("#updNotes"), page_a, "更新区说明")
                assert page_a.evaluate("Object.keys(localStorage).filter(k => k.startsWith('aw_update_notified_'))") == []

                # 重新打开发现新版本弹窗：说明纯文本、主按钮只能是「查看更新」（不直接下载）
                page_a.locator("#updShowNotice").click()
                modal = page_a.locator("#updateModal")
                expect(modal).to_be_visible()
                expect(page_a.locator("#updateModalTitle")).to_have_text("发现新版本 v1.3.1")
                expect(page_a.locator("#updateModalMeta")).to_contain_text("当前运行 v1.3.0")
                assert_notes_safe(page_a.locator("#updateModalNotes"), page_a, "弹窗说明")
                primary = page_a.locator("#updateModalPrimary")
                expect(primary).to_be_enabled()
                expect(primary).to_have_text("查看更新")
                assert primary.get_attribute("data-action") == "view"
                modal_buttons = [t.strip() for t in modal.locator("button").all_inner_texts()]
                assert not any(("准备更新" in t) or ("下载中" in t) or ("重试应用" in t) for t in modal_buttons), modal_buttons

                # 点主按钮只关闭弹窗并定位更新区，不触发下载
                primary.click()
                expect(modal).to_be_hidden()
                expect(section).to_be_visible()
                assert source.archive_requests == [], "弹窗主按钮不得直接发起下载"

                # 在更新区点「下载更新」开始准备（执行器未在线也可下载，只操作数据卷），按钮进入下载中且禁用
                btn.click()
                expect(btn).to_be_disabled()
                expect(btn).to_have_text("下载中…")
                expect(page_a.locator("#updStatusText")).to_contain_text("正在下载并校验更新包")
                expect(page_a.locator("#updDownloadMsg")).to_contain_text("下载并校验中")

                # 下载中再次打开弹窗：主按钮仍只是「查看更新」
                page_a.locator("#updShowNotice").click()
                expect(modal).to_be_visible()
                primary = page_a.locator("#updateModalPrimary")
                expect(primary).to_be_enabled()
                expect(primary).to_have_text("查看更新")
                assert primary.get_attribute("data-action") == "view"
                page_a.locator("#updateModalLater").click()
                expect(modal).to_be_hidden()

                # 放行下载，校验完成后进入「已准备」
                hold_v131.set()
                expect(page_a.locator("#updStatusText")).to_contain_text("更新包已准备完成", timeout=6000)
                expect(btn).to_be_disabled()
                expect(btn).to_have_text("已准备更新包")
                expect(page_a.locator("#updDownloadError")).to_be_hidden()
                expect(page_a.locator("#updDownloadMsg")).to_contain_text("SHA-256")
                assert len(source.archive_requests) == 1, source.archive_requests
                assert "Authorization" not in source.archive_requests[0]["headers"]

                # 再次打开弹窗：执行器离线时主按钮为应用占位且禁用，不发起任何应用请求
                write_executor_heartbeat(data_dir, online=False)
                page_a.reload()
                tab(page_a, "settings")
                page_a.locator("#updShowNotice").click()
                expect(modal).to_be_visible()
                primary = page_a.locator("#updateModalPrimary")
                expect(primary).to_be_disabled()
                expect(primary).to_have_text("应用更新到 v1.3.1")
                assert primary.get_attribute("data-action") == "apply"
                assert "未接入" in (primary.get_attribute("title") or "")
                assert len(source.archive_requests) == 1, "应用占位不得触发任何下载"
                page_a.locator("#updateModalClose").click()
                expect(modal).to_be_hidden()

                # 新版本 v1.3.2：包内版本不一致 → 显示失败原因并可重试
                source.set_releases("1.3.2", xss_notes("准备更新 v1.3.2"))
                source.set_archive("v1.3.2", make_source_archive("9.9.9"))
                page_a.locator("#updCheckNow").click()
                expect(page_a.locator("#updLatestVersion")).to_have_text("v1.3.2")
                expect(page_a.locator("#updStatusText")).to_contain_text("发现新版本 v1.3.2")
                expect(page_a.locator("#updStatusText")).to_contain_text("尚未准备更新包")
                expect(page_a.locator("#updDownloadMsg")).to_have_text("")
                assert_notes_safe(page_a.locator("#updNotes"), page_a, "新版本说明")
                expect(btn).to_be_enabled()
                expect(btn).to_have_text("下载更新")

                # 执行器离线/未接入时手动重试下载仍可用
                btn.click()
                expect(page_a.locator("#updDownloadError")).to_be_visible()
                expect(page_a.locator("#updDownloadError")).to_contain_text("版本")
                expect(page_a.locator("#updDownloadError")).to_contain_text("9.9.9")
                expect(page_a.locator("#updDownloadError")).to_contain_text("可重试")
                expect(page_a.locator("#updStatusText")).to_contain_text("更新包准备失败，可重试")
                expect(btn).to_be_enabled()
                expect(btn).to_have_text("重试下载")
                expect(page_a.locator("#updDownloadMsg")).to_contain_text("下载准备失败")
                assert len(source.archive_requests) == 2

                source.set_archive("v1.3.2", make_source_archive("1.3.2"))
                btn.click()
                expect(page_a.locator("#updStatusText")).to_contain_text("更新包已准备完成", timeout=6000)
                expect(page_a.locator("#updDownloadError")).to_be_hidden()
                expect(btn).to_be_disabled()
                expect(btn).to_have_text("已准备更新包")
                expect(page_a.locator("#updDownloadMsg")).to_contain_text("SHA-256")
                assert len(source.archive_requests) == 3

                # 仪表盘徽标常驻并可跳转设置区
                tab(page_a, "chat")
                badge = page_a.locator("#dashUpdateBadge")
                expect(badge).to_be_visible()
                expect(badge).to_contain_text("待应用更新 v1.3.2")
                badge.click()
                expect(page_a.locator('section[data-view="settings"]')).to_be_visible()
                expect(section).to_be_visible()
                assert not errors_a, errors_a
                ctx_a.close()
                ctx_a = None
                write_executor_heartbeat(data_dir, online=False)
                print("  ✓ 手动检查/准备状态/失败重试/弹窗仅查看更新/更新区下载/应用占位/徽标")

                # ============ 场景 B：自动检查开启 → 自动下载状态 / 弹窗每版本一次 ============
                source.set_releases("1.3.3", xss_notes("自动准备 v1.3.3"))
                hold_v133 = threading.Event()
                source.set_archive("v1.3.3", make_source_archive("1.3.3"), hold=hold_v133)
                status, _ = api_call(gw, "PUT", "/api/settings", token, {"update_check_enabled": True})
                assert status == 200
                wait_status(gw, token, lambda s: s.get("latestVersion") == "1.3.3"
                            and s.get("download", {}).get("status") == "downloading",
                            "自动检查发现新版本并进入下载中")

                ctx_b, page_b, errors_b = open_page(browser, gw, token)
                modal_b = page_b.locator("#updateModal")
                expect(modal_b).to_be_visible(timeout=6000)
                expect(page_b.locator("#updateModalTitle")).to_have_text("发现新版本 v1.3.3")
                assert_notes_safe(page_b.locator("#updateModalNotes"), page_b, "自动弹窗说明")
                assert page_b.evaluate("localStorage.getItem('aw_update_notified_v1.3.3')") == "1"
                primary_b = page_b.locator("#updateModalPrimary")
                expect(primary_b).to_be_enabled()
                expect(primary_b).to_have_text("查看更新")

                # 点主按钮关闭弹窗并定位更新区：正在下载的状态可见且按钮禁用
                primary_b.click()
                expect(modal_b).to_be_hidden()
                expect(page_b.locator("#updStatusText")).to_contain_text("正在下载并校验更新包")
                expect(page_b.locator("#updDownloadBtn")).to_be_disabled()
                expect(page_b.locator("#updDownloadBtn")).to_have_text("下载中…")

                # 放行下载，快速轮询自动更新为已准备
                hold_v133.set()
                expect(page_b.locator("#updStatusText")).to_contain_text("更新包已准备完成", timeout=8000)
                expect(page_b.locator("#updDownloadBtn")).to_be_disabled()
                expect(page_b.locator("#updDownloadBtn")).to_have_text("已准备更新包")
                expect(page_b.locator("#updDownloadBtn")).to_be_visible()

                # 同浏览器重载：同版本不再自动弹窗，徽标仍常驻，可手动重新打开弹窗
                page_b.reload()
                expect(page_b.locator("#updateModal")).to_be_hidden()
                badge_b = page_b.locator("#dashUpdateBadge")
                expect(badge_b).to_be_visible()
                expect(badge_b).to_contain_text("待应用更新 v1.3.3")
                tab(page_b, "settings")
                expect(page_b.locator("#updateModal")).to_be_hidden()
                page_b.locator("#updShowNotice").click()
                expect(modal_b).to_be_visible()
                expect(page_b.locator("#updateModalTitle")).to_have_text("发现新版本 v1.3.3")
                expect(page_b.locator("#updateModalPrimary")).to_be_disabled()
                expect(page_b.locator("#updateModalPrimary")).to_have_text("应用更新到 v1.3.3")
                assert_notes_safe(page_b.locator("#updateModalNotes"), page_b, "重开弹窗说明")
                page_b.locator("#updateModalClose").click()
                expect(modal_b).to_be_hidden()

                # 新版本 v1.3.4：每浏览器每版本各自动弹一次
                source.set_releases("1.3.4", xss_notes("自动准备 v1.3.4"))
                source.set_archive("v1.3.4", make_source_archive("1.3.4"))
                page_b.locator("#updCheckNow").click()
                expect(modal_b).to_be_visible(timeout=6000)
                expect(page_b.locator("#updateModalTitle")).to_have_text("发现新版本 v1.3.4")
                assert_notes_safe(page_b.locator("#updateModalNotes"), page_b, "v1.3.4 弹窗说明")
                assert page_b.evaluate("localStorage.getItem('aw_update_notified_v1.3.3')") == "1"
                assert page_b.evaluate("localStorage.getItem('aw_update_notified_v1.3.4')") == "1"
                page_b.locator("#updateModalLater").click()
                expect(modal_b).to_be_hidden()
                expect(page_b.locator("#updStatusText")).to_contain_text("更新包已准备完成", timeout=8000)
                expect(page_b.locator("#updDownloadBtn")).to_be_disabled()
                expect(page_b.locator("#updDownloadBtn")).to_have_text("已准备更新包")

                # 再次刷新：v1.3.4 也不会再次自动弹出；徽标仍常驻
                page_b.reload()
                expect(page_b.locator("#updateModal")).to_be_hidden()
                expect(page_b.locator("#dashUpdateBadge")).to_be_visible()
                expect(page_b.locator("#dashUpdateBadge")).to_contain_text("待应用更新 v1.3.4")
                tab(page_b, "settings")
                expect(page_b.locator("#updateModal")).to_be_hidden()
                page_b.locator("#updShowNotice").click()
                expect(modal_b).to_be_visible()
                expect(page_b.locator("#updateModalPrimary")).to_be_disabled()
                expect(page_b.locator("#updateModalPrimary")).to_have_text("应用更新到 v1.3.4")
                page_b.locator("#updateModalClose").click()
                expect(modal_b).to_be_hidden()
                assert not errors_b, errors_b
                print("  ✓ 自动下载状态/弹窗每版本一次/重载不重复/徽标常驻/应用占位")
                print("✓ 浏览器验收：源码包准备状态、失败重试、纯文本说明与发现新版本弹窗去重")
        finally:
            for ctx in (ctx_a, ctx_b):
                if ctx is not None:
                    ctx.close()
            browser.close()
            source.close()
            router.shutdown()
            router.server_close()


if __name__ == "__main__":
    main()
