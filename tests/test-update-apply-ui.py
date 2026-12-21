"""浏览器回归：应用更新确认框、执行器在线/离线降级与更新进行中到恢复（工单 03）。

运行：py -3.13 tests/test-update-apply-ui.py
不访问真实 GitHub、不调用真实 Docker：更新源为本地模拟服务，执行器状态由测试写数据卷文件模拟。
"""

import gzip
import hashlib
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
MANUAL_CMD = "docker compose build --no-cache --pull && docker compose up -d"
MANUAL_CMD_UPDATER = (
    "docker compose --profile updater build --no-cache --pull "
    "&& docker compose --profile updater up -d"
)


def managed_tag(container_name, version, suffix):
    """与执行器同口径的 hash-first 受管镜像标签。"""
    instance_id = hashlib.sha256(container_name.encode("utf-8")).hexdigest()[:10] + "-" + container_name
    return f"aiwork-gateway:update-{instance_id}-v{version}-{suffix}"


def iso_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_source_archive(version):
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


def xss_whats_new():
    return (
        "本次更新 v1.3.1\n"
        "- 新增可选更新执行器与安全应用更新\n"
        "- 说明里的 <b>粗体</b> 与 <img src=x onerror=\"window.__applyXss=1\"> 必须按纯文本显示\n"
        "- 还有 <script>window.__applyXss=2</script> 不执行"
    )


class UpdateSource:
    def __init__(self):
        self.releases = []
        self.etag = '"apply-ui-etag-1"'
        self.archives = {}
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
                    body = source.archives.get(tag)
                    if body is None:
                        self.send_response(404)
                        self.end_headers()
                        return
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

    def set_release(self, version, notes):
        self.etag = f'"apply-ui-{version}-{time.time_ns()}"'
        self.releases = [{
            "tag_name": f"v{version}",
            "draft": False,
            "prerelease": False,
            "body": notes,
            "html_url": f"https://github.com/{REPO}/releases/tag/v{version}",
            "published_at": "2026-12-20T08:00:00Z",
        }]
        self.archives[f"v{version}"] = make_source_archive(version)

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class ExecutorSim:
    """模拟独立执行器向数据卷写状态/心跳（原子替换），验证网关通过心跳判定在线。"""

    def __init__(self, data_dir):
        self.data_dir = Path(data_dir)
        self.path = self.data_dir / "update-executor.json"
        self.lock = threading.Lock()
        self.state = {
            "schemaVersion": 1,
            "heartbeatAt": iso_now(),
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
        self.stop_event = threading.Event()
        self.thread = None

    def _write_locked(self):
        tmp = self.path.with_name(self.path.name + f".tmp-{time.time_ns()}")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=2), encoding="utf-8")
        for attempt in range(40):
            try:
                os.replace(tmp, self.path)
                return
            except PermissionError:
                if attempt == 39:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
                    raise
                time.sleep(0.01)

    def write_once(self):
        with self.lock:
            self.state["heartbeatAt"] = iso_now()
            self._write_locked()

    def go_offline(self):
        with self.lock:
            try:
                self.path.unlink()
            except FileNotFoundError:
                pass

    def go_stale_heartbeat(self):
        """保留执行器状态文件与其中的 running 操作，只把心跳写成过期，验证离线派生而非 pending 合成。"""
        with self.lock:
            self.state["heartbeatAt"] = "2020-01-01T00:00:00.000Z"
            self._write_locked()

    def start_heartbeat(self, interval=0.4):
        self.stop_event.clear()

        def loop():
            while not self.stop_event.is_set():
                try:
                    self.write_once()
                except OSError:
                    pass
                self.stop_event.wait(interval)

        self.thread = threading.Thread(target=loop, daemon=True)
        self.thread.start()

    def stop_heartbeat(self):
        self.stop_event.set()
        if self.thread is not None:
            self.thread.join(timeout=2)
            self.thread = None

    def update(self, **fields):
        with self.lock:
            self.state.update(fields)
            self.state["heartbeatAt"] = iso_now()
            self._write_locked()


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


def refresh_update_status(page):
    tab(page, "chat")
    tab(page, "settings")


def main():
    source = UpdateSource()
    with sync_playwright() as engine, TemporaryDirectory() as temp:
        router = ThreadingHTTPServer((HOST, 0), Router)
        Thread(target=router.serve_forever, daemon=True).start()
        gw = Gateway(Path(temp), router)
        gw.env.update({
            "UPDATE_SOURCE_API_BASE": source.base,
            "UPDATE_SOURCE_DOWNLOAD_BASE": source.base,
            "UPDATE_SOURCE_REPO": REPO,
            "UPDATE_CHECK_ENABLED": "0",
            "UPDATE_CHECK_STARTUP_DELAY_MS": "3600000",
            "UPDATE_CHECK_INTERVAL_MS": "3600000",
            "UPDATE_CHECK_MIN_INTERVAL_MS": "0",
            "UPDATE_CHECK_TIMEOUT_MS": "2000",
            "UPDATE_DOWNLOAD_TIMEOUT_MS": "10000",
            "UPDATE_EXECUTOR_OFFLINE_MS": "15000",
            "UPDATE_APPLY_PENDING_TIMEOUT_MS": "60000",
        })
        token = gw.keys["admin"]["token"]
        request_file = Path(temp) / "update-request.json"
        sim = ExecutorSim(temp)
        browser = engine.chromium.launch()
        ctx = page = None
        try:
            with gw.running():
                source.set_release("1.3.1", "发现新版本 v1.3.1\n- 准备完成")
                ctx = browser.new_context(permissions=["clipboard-read", "clipboard-write"])
                page = ctx.new_page()
                page.set_default_timeout(8000)
                errors = []
                page.on("pageerror", lambda err: errors.append(err.name))
                page.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
                page.add_init_script("window.__applyXss = 0;")
                page.add_init_script("localStorage.setItem('aw_api_key'," + json.dumps(token) + ")")
                page.goto(gw.url)

                tab(page, "settings")
                section = page.locator("#updateSection")
                expect(section).to_be_visible()

                # 手动检查并下载准备更新包（下载只操作数据卷，不要求执行器在线）
                page.locator("#updCheckNow").click()
                expect(page.locator("#updLatestVersion")).to_have_text("v1.3.1")
                expect(page.locator("#updDownloadBtn")).to_be_enabled()
                page.locator("#updDownloadBtn").click()
                expect(page.locator("#updStatusText")).to_contain_text("更新包已准备完成", timeout=8000)
                expect(page.locator("#updDownloadBtn")).to_have_text("已准备更新包")
                # 准备完成后切回离线，用于验证执行器离线降级展示
                sim.go_offline()
                refresh_update_status(page)

                # ===== 场景 A：执行器未接入/离线 → 无可用应用按钮，显示可复制手动升级命令 =====
                expect(page.locator("#updExecutorState")).to_contain_text("未接入或离线")
                expect(page.locator("#updManualUpgrade")).to_be_visible()
                expect(page.locator("#updManualCmd")).to_have_text(MANUAL_CMD)
                expect(page.locator("#updManualCmdUpdater")).to_have_text(MANUAL_CMD_UPDATER)
                expect(page.locator("#updManualUpdaterHint")).to_contain_text("--profile updater")
                expect(page.locator("#updCopyManualCmd")).to_be_visible()
                expect(page.locator("#updCopyManualCmdUpdater")).to_be_visible()
                page.locator("#updCopyManualCmd").click()
                expect(page.locator("#updCopyManualMsg")).to_contain_text("已复制")
                assert page.evaluate("navigator.clipboard.readText()") == MANUAL_CMD
                page.locator("#updCopyManualCmdUpdater").click()
                expect(page.locator("#updCopyManualMsgUpdater")).to_contain_text("已复制")
                assert page.evaluate("navigator.clipboard.readText()") == MANUAL_CMD_UPDATER
                expect(page.locator("#updApplyBtn")).to_be_hidden()
                expect(page.locator("#updApplyRow")).to_be_hidden()
                assert not request_file.exists(), "执行器离线时不得写入请求文件"

                page.locator("#updShowNotice").click()
                modal = page.locator("#updateModal")
                expect(modal).to_be_visible()
                primary = page.locator("#updateModalPrimary")
                expect(primary).to_be_disabled()
                expect(primary).to_have_text("应用更新到 v1.3.1")
                assert "未接入" in (primary.get_attribute("title") or "")
                page.locator("#updateModalClose").click()
                expect(modal).to_be_hidden()
                expect(page.locator("#applyConfirm")).to_be_hidden()
                print("  ✓ 离线降级：无可用应用按钮 / 可复制手动升级命令 / 弹窗禁用占位")

                # ===== 场景 B：执行器在线 → 应用按钮 → 确认框显示在途数/重启提示 → 应用进行中 → 恢复新版本 =====
                sim.start_heartbeat(0.4)
                refresh_update_status(page)
                sim.write_once()
                refresh_update_status(page)
                expect(page.locator("#updExecutorState")).to_contain_text("在线", timeout=6000)
                expect(page.locator("#updManualUpgrade")).to_be_hidden()
                apply_btn = page.locator("#updApplyBtn")
                expect(apply_btn).to_be_visible()
                expect(apply_btn).to_be_enabled()
                expect(apply_btn).to_have_text("应用更新到 v1.3.1")
                expect(page.locator("#updApplyRow")).to_be_visible()

                # 发现新版本弹窗主按钮：在线且已准备时可用，点开确认框
                page.locator("#updShowNotice").click()
                expect(modal).to_be_visible()
                primary = page.locator("#updateModalPrimary")
                expect(primary).to_be_enabled()
                expect(primary).to_have_text("应用更新到 v1.3.1")
                assert primary.get_attribute("data-action") == "apply"
                primary.click()
                expect(modal).to_be_hidden()
                confirm = page.locator("#applyConfirm")
                expect(confirm).to_be_visible()
                meta = page.locator("#applyConfirmMeta")
                expect(meta).to_contain_text("当前版本 v1.3.0")
                expect(meta).to_contain_text("目标版本 v1.3.1")
                expect(meta).to_contain_text("当前在途请求数：0")
                warn = page.locator("#applyConfirmWarn")
                expect(warn).to_contain_text("重启")
                expect(warn).to_contain_text("短暂中断")
                expect(warn).to_contain_text("在途请求可能超时")
                expect(warn).to_contain_text("自动刷新到新版本")
                # 取消不产生请求
                page.locator("#applyConfirmCancel").click()
                expect(confirm).to_be_hidden()
                assert not request_file.exists(), "取消确认后不得写入请求文件"

                # 从更新区按钮打开确认框并确认
                apply_btn.click()
                expect(confirm).to_be_visible()
                expect(page.locator("#applyConfirmMeta")).to_contain_text("当前在途请求数：0")
                page.locator("#applyConfirmOk").click()
                expect(confirm).to_be_hidden()

                deadline = time.time() + 5
                while not request_file.exists() and time.time() < deadline:
                    time.sleep(0.05)
                assert request_file.exists(), "确认后应写入请求文件"
                req = json.loads(request_file.read_text(encoding="utf-8"))
                assert req["action"] == "apply" and req["targetVersion"] == "1.3.1", req
                req_id = req["id"]
                assert req_id.startswith("req-"), req_id

                # 进行中：轮询到 queued 阶段，冲突操作被禁用
                expect(page.locator("#updStatusText")).to_contain_text("正在应用更新到 v1.3.1", timeout=5000)
                expect(page.locator("#updStatusText")).to_contain_text("等待执行器接手")
                expect(page.locator("#updCheckNow")).to_be_disabled()
                expect(page.locator("#updDownloadBtn")).to_be_disabled()
                expect(apply_btn).to_be_disabled()
                expect(apply_btn).to_have_text("更新进行中…")
                expect(page.locator("#updApplyMsg")).to_contain_text("等待执行器接手")

                # 模拟执行器接手：阶段进度显示
                started = iso_now()
                sim.update(operation={
                    "id": req_id,
                    "action": "apply",
                    "targetVersion": "1.3.1",
                    "status": "running",
                    "phase": "building",
                    "message": "正在构建 v1.3.1 本地镜像",
                    "startedAt": started,
                    "finishedAt": None,
                    "rolledBack": False,
                })
                expect(page.locator("#updStatusText")).to_contain_text("构建本地镜像", timeout=5000)
                expect(page.locator("#updStatusText")).to_contain_text("网关可能短暂不可用")
                expect(page.locator("#updApplyMsg")).to_contain_text("构建本地镜像")
                expect(page.locator("#updCheckNow")).to_be_disabled()

                # ===== 场景 C：新版本健康失败 → 自动回滚，更新区显示失败/已回滚与原因，可重试 =====
                failed_at = iso_now()
                sim.update(operation={
                    "id": req_id,
                    "action": "apply",
                    "targetVersion": "1.3.1",
                    "status": "failed",
                    "phase": "waiting_healthy",
                    "message": "新容器健康检查未通过（unhealthy）；已自动回滚并恢复旧容器",
                    "startedAt": started,
                    "finishedAt": failed_at,
                    "rolledBack": True,
                    "backupContainer": "aiwork-update-backup-deadbeef",
                })
                expect(page.locator("#updStatusText")).to_contain_text("上次更新失败（已自动回滚）", timeout=6000)
                expect(page.locator("#updCurrentVersion")).to_have_text("v1.3.0")
                expect(page.locator("#updApplyError")).to_be_visible()
                expect(page.locator("#updApplyError")).to_contain_text("上次更新失败")
                expect(page.locator("#updApplyError")).to_contain_text("健康检查未通过")
                expect(page.locator("#updApplyError")).to_contain_text("已自动回滚")
                expect(page.locator("#dashUpdateBadge")).to_contain_text("更新失败（已回滚）")
                expect(page.locator("#updDownloadBtn")).to_have_text("已准备更新包")
                expect(page.locator("#updDownloadBtn")).to_be_disabled()
                expect(page.locator("#updCheckNow")).to_be_enabled()
                expect(apply_btn).to_be_visible()
                expect(apply_btn).to_be_enabled()
                expect(apply_btn).to_have_text("重试应用更新到 v1.3.1")
                assert apply_btn.get_attribute("data-retry") == "1"
                expect(page.locator("#updApplyMsg")).to_contain_text("可重试应用")

                # 重试入口可重新发起应用（新请求 ID），不会因上次失败永久禁用
                apply_btn.click()
                expect(confirm).to_be_visible()
                page.locator("#applyConfirmOk").click()
                expect(confirm).to_be_hidden()
                deadline = time.time() + 5
                req2 = None
                while time.time() < deadline:
                    try:
                        current_req = json.loads(request_file.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        current_req = None
                    if current_req and current_req.get("id") != req_id:
                        req2 = current_req
                        break
                    time.sleep(0.05)
                assert req2 is not None, "重试应写入新的请求文件"
                req2_id = req2["id"]
                assert req2["action"] == "apply" and req2["targetVersion"] == "1.3.1", req2
                expect(page.locator("#updStatusText")).to_contain_text("正在应用更新到 v1.3.1", timeout=5000)
                expect(page.locator("#updApplyError")).to_be_hidden()

                # 模拟重试成功：页面自动刷新到新版本并展示纯文本「本次更新」说明
                notes = xss_whats_new()
                started2 = iso_now()
                finished = iso_now()
                boot_before_success = page.evaluate("performance.timeOrigin")
                sim.update(
                    operation={
                        "id": req2_id,
                        "action": "apply",
                        "targetVersion": "1.3.1",
                        "status": "succeeded",
                        "phase": "done",
                        "message": "已更新到 v1.3.1",
                        "startedAt": started2,
                        "finishedAt": finished,
                        "rolledBack": False,
                        "backupContainer": None,
                    },
                    currentVersion="1.3.1",
                    currentImage=managed_tag("aiwork", "1.3.1", "aabbccdd-xyz"),
                    currentImageId="sha256:newimage",
                    previousVersion="1.3.0",
                    previousImage=managed_tag("aiwork", "1.3.0", "aabbccdd-base"),
                    previousImageId="sha256:oldimage",
                    whatsNew={"version": "1.3.1", "notes": notes, "appliedAt": finished},
                    handledRequestIds=[req_id, req2_id],
                )
                # 应用成功会替换容器：以 v1.3.1 进程重启网关夹具，模拟新容器里的网关自报新版本
                gw.env["GATEWAY_VERSION"] = "1.3.1"
                gw.stop()
                gw.start()
                page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
                # 服务恢复后页面应自动刷新一次（性能时间源变化），且保留原视图/TAB
                page.wait_for_function(
                    "t => performance.timeOrigin !== t", arg=boot_before_success, timeout=8000
                )
                expect(page.locator("#updateSection")).to_be_visible()
                expect(page.locator("#updCurrentVersion")).to_have_text("v1.3.1", timeout=6000)
                expect(page.locator("#updPrevVersion")).to_have_text("v1.3.0")
                expect(page.locator("#updStatusText")).to_contain_text("已是最新版本（v1.3.1）")
                expect(page.locator("#updCheckNow")).to_be_enabled()
                expect(page.locator("#updDownloadBtn")).to_be_hidden()
                expect(apply_btn).to_be_hidden()
                expect(page.locator("#updApplyError")).to_be_hidden()
                expect(page.locator("#updExecutorState")).to_contain_text("在线")

                wn = page.locator("#updWhatsNewWrap")
                expect(wn).to_be_visible()
                expect(page.locator("#updWhatsNewTitle")).to_contain_text("本次更新 · v1.3.1")
                notes_el = page.locator("#updWhatsNewNotes")
                text = notes_el.text_content()
                assert "<b>粗体</b>" in text and "<img src=x onerror=" in text and "<script>" in text, text
                assert notes_el.locator("img").count() == 0, "不得把更新说明解析为 HTML"
                assert notes_el.locator("b").count() == 0
                assert notes_el.locator("script").count() == 0
                assert page.evaluate("window.__applyXss") == 0, "更新说明中的脚本不得执行"
                # 自动刷新到新版本后首次自动弹出「本次更新」弹窗（纯文本），关闭后不再重复
                wn_modal = page.locator("#whatsNewModal")
                expect(wn_modal).to_be_visible(timeout=6000)
                expect(page.locator("#whatsNewTitle")).to_contain_text("本次更新 · v1.3.1")
                wn_notes_text = page.locator("#whatsNewNotes").text_content()
                assert "<b>粗体</b>" in wn_notes_text and "<img src=x onerror=" in wn_notes_text, wn_notes_text
                assert page.evaluate("window.__applyXss") == 0, "本次更新弹窗说明不得执行脚本"
                page.locator("#whatsNewOk").click()
                expect(wn_modal).to_be_hidden()
                assert page.evaluate("localStorage.getItem('aw_update_last_seen_version')") == "1.3.1"
                # 自动刷新只发生一次，不产生刷新循环
                boot_after = page.evaluate("performance.timeOrigin")
                page.wait_for_timeout(700)
                assert page.evaluate("performance.timeOrigin") == boot_after, "版本未再变化时不得循环刷新"
                assert boot_after != boot_before_success
                # 之后再次刷新：版本未变化，「本次更新」不再自动弹出
                page.reload()
                tab(page, "settings")
                expect(page.locator("#updCurrentVersion")).to_have_text("v1.3.1")
                page.wait_for_timeout(400)
                expect(page.locator("#whatsNewModal")).to_be_hidden()
                assert page.evaluate("localStorage.getItem('aw_update_last_seen_version')") == "1.3.1"

                # ===== 场景 D：执行器中途离线 + 残留 running 操作 → 暂存状态派生中断、停止 600ms 快轮询 =====
                status_times = []
                def track_status_req(req):
                    if "/api/update/status" in req.url:
                        status_times.append(time.monotonic())
                page.on("request", track_status_req)
                fast_phase_start = time.monotonic()
                sim.update(operation={
                    "id": req2_id,
                    "action": "apply",
                    "targetVersion": "1.3.1",
                    "status": "running",
                    "phase": "building",
                    "message": "正在构建 v1.3.2 本地镜像",
                    "startedAt": iso_now(),
                    "finishedAt": None,
                    "rolledBack": False,
                })
                refresh_update_status(page)
                expect(page.locator("#updStatusText")).to_contain_text("构建本地镜像", timeout=5000)
                # 正向断言曾进入 600ms 快轮询：记录到至少两次间隔 <1s 的状态请求
                fast_deadline = time.time() + 6
                fast_pair = False
                while time.time() < fast_deadline:
                    recent = [t for t in status_times if t >= fast_phase_start]
                    if len(recent) >= 2 and any(b - a < 1.0 for a, b in zip(recent, recent[1:])):
                        fast_pair = True
                        break
                    page.wait_for_timeout(100)
                assert fast_pair, (
                    "执行器在线运行中应进入 600ms 快轮询（至少两次间隔 <1s 的状态请求），"
                    f"实际请求时间：{[t for t in status_times if t >= fast_phase_start]}"
                )
                sim.stop_heartbeat()
                sim.go_stale_heartbeat()
                executor_file = Path(temp) / "update-executor.json"
                assert executor_file.exists(), "离线派生场景应保留执行器状态文件"
                retained = json.loads(executor_file.read_text(encoding="utf-8"))
                assert retained["heartbeatAt"] == "2020-01-01T00:00:00.000Z", retained
                assert retained["operation"]["status"] == "running", retained
                refresh_update_status(page)
                expect(page.locator("#updStatusText")).to_contain_text("执行器已离线", timeout=5000)
                expect(page.locator("#updStatusText")).to_contain_text("中断")
                expect(page.locator("#updStatusText")).to_contain_text("最后阶段：building")
                expect(page.locator("#updExecutorState")).to_contain_text("离线")
                expect(page.locator("#dashUpdateBadge")).to_contain_text("更新中断（执行器离线）")
                expect(page.locator("#updApplyBtn")).to_be_hidden()
                expect(page.locator("#updManualUpgrade")).to_be_visible()
                offline_confirmed = time.monotonic()
                # 事件/静默窗口断言：等最后一个已排队的快轮询收尾；连续 1.05s 无状态请求即视为停止
                quiet_deadline = time.monotonic() + 6.0
                while time.monotonic() < quiet_deadline:
                    page.wait_for_timeout(50)
                    last_request_at = status_times[-1] if status_times else offline_confirmed
                    if time.monotonic() - last_request_at >= 1.05:
                        break
                else:
                    raise AssertionError(
                        "执行器离线中断后应停止 600ms 快轮询（连续 1.05s 无状态请求），"
                        f"最近状态请求时间：{status_times[-8:]}"
                    )
                # 停止后不得再出现间隔 <1s 的连续状态请求（允许一次此前已排队的收尾请求）
                tail_times = [t for t in status_times if t > offline_confirmed]
                tail_gaps = [b - a for a, b in zip(tail_times, tail_times[1:])]
                assert all(g >= 1.0 for g in tail_gaps), f"停止后仍存在 <1s 的状态请求间隔：{tail_gaps}"
                assert not errors, errors
                print("  ✓ 在线：应用按钮 / 确认框在当前版本/目标版本/在途数/重启提示 / 取消无请求 / 进行中禁用冲突操作与阶段进度 / 失败已回滚展示与重试入口 / 重试成功与纯文本本次更新 / 离线中断状态与停止快轮询")

                # ===== 场景 E：启用管理口令，应用成功并重启网关后管理会话失效（内存会话丢失） =====
                ctx.close()
                ctx = None
                admin_pwd = "ApplyAdminPass_2026!"
                gw.stop()
                gw.env["ADMIN_PASSWORD"] = admin_pwd
                # 场景 E 从当前运行 v1.3.0 重新开始：网关进程版本复位
                gw.env["GATEWAY_VERSION"] = "1.3.0"
                gw.start()
                sim.update(
                    operation=None,
                    containerName="aiwork",
                    currentVersion="1.3.0",
                    currentImage=managed_tag("aiwork", "1.3.0", "00000000-prev"),
                    currentImageId="sha256:oldimage",
                    previousVersion=None,
                    previousImage=None,
                    previousImageId=None,
                    whatsNew=None,
                    handledRequestIds=[],
                )
                sim.update(operation={
                    "id": "req-admin-session-01",
                    "action": "apply",
                    "targetVersion": "1.3.1",
                    "status": "running",
                    "phase": "building",
                    "message": "正在构建 v1.3.1 本地镜像",
                    "startedAt": iso_now(),
                    "finishedAt": None,
                    "rolledBack": False,
                })
                sim.start_heartbeat(0.3)
                ctx2 = browser.new_context()
                page2 = ctx2.new_page()
                page2.set_default_timeout(8000)
                errors2 = []
                page2.on("pageerror", lambda err: errors2.append(err.name))
                page2.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
                page2.add_init_script("localStorage.setItem('aw_api_key'," + json.dumps(token) + ");")
                page2.add_init_script("localStorage.setItem('aw_update_notified_v1.3.1', '1');")
                page2.add_init_script("localStorage.setItem('aw_update_last_seen_version', '1.3.0');")
                status_resp = []
                status_reqs = []
                def track_status_resp(resp):
                    if "/api/update/status" in resp.url:
                        status_resp.append((time.monotonic(), resp.status))
                def track_status_req(req):
                    if "/api/update/status" in req.url:
                        status_reqs.append(time.monotonic())
                page2.on("response", track_status_resp)
                page2.on("request", track_status_req)
                try:
                    page2.goto(gw.url)
                    tab(page2, "settings")
                    expect(page2.locator("#adminLoginGate")).to_be_visible(timeout=6000)
                    page2.locator("#adminPwdInput").fill(admin_pwd)
                    page2.locator("#adminLoginBtn").click()
                    expect(page2.locator("#updCurrentVersion")).to_have_text("v1.3.0", timeout=6000)
                    expect(page2.locator("#updStatusText")).to_contain_text("正在应用更新到 v1.3.1", timeout=6000)
                    expect(page2.locator("#updStatusText")).to_contain_text("构建本地镜像", timeout=6000)
                    assert any(s == 200 for _, s in status_resp), status_resp

                    # 应用成功并重启网关：新进程的 AdminSessionStore 为空，旧 token/cookie 失效
                    notes_e = "本次更新 v1.3.1\n- 修复管理会话在更新后失效导致页面卡在应用更新"
                    finished_e = iso_now()
                    sim.update(
                        operation={
                            "id": "req-admin-session-01",
                            "action": "apply",
                            "targetVersion": "1.3.1",
                            "status": "succeeded",
                            "phase": "done",
                            "message": "已更新到 v1.3.1",
                            "startedAt": iso_now(),
                            "finishedAt": finished_e,
                            "rolledBack": False,
                            "backupContainer": None,
                        },
                        currentVersion="1.3.1",
                        currentImage=managed_tag("aiwork", "1.3.1", "aabbccdd-xyz"),
                        currentImageId="sha256:newimage",
                        previousVersion="1.3.0",
                        previousImage=managed_tag("aiwork", "1.3.0", "00000000-prev"),
                        previousImageId="sha256:oldimage",
                        whatsNew={"version": "1.3.1", "notes": notes_e, "appliedAt": finished_e},
                        handledRequestIds=["req-admin-session-01"],
                    )
                    restart_mark = time.monotonic()
                    gw.stop()
                    # 应用成功并重启：新容器运行 v1.3.1，新进程的 AdminSessionStore 为空，旧 token/cookie 失效
                    gw.env["GATEWAY_VERSION"] = "1.3.1"
                    gw.start()
                    # 状态轮询遇到 401：必须停止失效快轮询并按既有 gate 流程弹出管理登录
                    expect(page2.locator("#adminLoginGate")).to_be_visible(timeout=10000)
                    gate_open_at = time.monotonic()
                    page2.wait_for_timeout(1600)
                    # 用请求发起时间判断，避免 gate 弹出前已发出的在途响应晚到被误判为“gate 后轮询”
                    unauth = [t for t, s in status_resp if t >= restart_mark and s == 401]
                    assert 1 <= len(unauth) <= 3, (
                        f"管理会话失效应只触发有限次 401 并停止快轮询，实际 401 次数：{len(unauth)}"
                    )
                    late = [t for t in status_reqs if t > gate_open_at + 0.05]
                    assert not late, f"弹出管理登录后仍发起 /api/update/status 请求：{late}"
                    # 触发可见性刷新：管理会话失效期间也不得重新发起状态轮询
                    req_count_before_vis = len(status_reqs)
                    page2.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
                    page2.wait_for_timeout(350)
                    assert len(status_reqs) == req_count_before_vis, (
                        f"管理登录 gate 弹出后 visibilitychange 仍轮询状态：{status_reqs[req_count_before_vis:]}"
                    )

                    # 重新登录后恢复状态加载，并在版本变化时自动刷新到新版本、展示「本次更新」
                    boot_before = page2.evaluate("performance.timeOrigin")
                    page2.locator("#adminPwdInput").fill(admin_pwd)
                    page2.locator("#adminLoginBtn").click()
                    page2.wait_for_function(
                        "t => performance.timeOrigin !== t", arg=boot_before, timeout=8000
                    )
                    expect(page2.locator("#updCurrentVersion")).to_have_text("v1.3.1", timeout=8000)
                    expect(page2.locator("#updWhatsNewWrap")).to_be_visible(timeout=6000)
                    expect(page2.locator("#updWhatsNewTitle")).to_contain_text("本次更新 · v1.3.1")
                    wn_modal2 = page2.locator("#whatsNewModal")
                    expect(wn_modal2).to_be_visible(timeout=6000)
                    expect(page2.locator("#whatsNewNotes")).to_contain_text("管理会话")
                    page2.locator("#whatsNewOk").click()
                    expect(wn_modal2).to_be_hidden()
                    assert page2.evaluate("localStorage.getItem('aw_admin_token')") not in (None, "")
                    assert not errors2, errors2
                    print("  ✓ 管理口令会话失效：停止 401 快轮询并引导重新登录 / 登录后恢复状态加载、自动刷新新版本与纯文本本次更新")
                finally:
                    sim.stop_heartbeat()
                    ctx2.close()
                print("✓ 浏览器验收：执行器离线降级、应用确认框、更新进度、失败自动回滚与重试恢复新版本、管理会话失效恢复")
        finally:
            sim.stop_heartbeat()
            if ctx is not None:
                ctx.close()
            browser.close()
            source.close()
            router.shutdown()
            router.server_close()


if __name__ == "__main__":
    main()
