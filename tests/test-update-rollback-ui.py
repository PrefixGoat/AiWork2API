"""浏览器回归：手动回退到上一版本（工单 05）。

运行：py -3.13 tests/test-update-rollback-ui.py
不访问真实 GitHub、不调用真实 Docker：更新源为本地模拟服务，执行器状态与心跳由测试写入数据卷文件模拟。
覆盖：离线降级不出现假回退按钮、在线「回退到 vX」入口、二次确认框（版本/在途数/重启提示）、
与应用确认框及发现新版本/本次更新弹窗互斥、回退进行中禁用冲突操作与阶段进度、失败恢复展示、
重试与成功互换（清空本次更新说明、可再切回）、纯文本安全渲染。
"""

import hashlib
import importlib.util
import io
import json
import os
import tarfile
import gzip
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
CUR = "1.3.1"
PREV = "1.3.0"
NEXT = "1.3.2"


def managed_tag(container_name, version, suffix):
    """与执行器同口径的 hash-first 受管镜像标签：aiwork-gateway:update-<hash10>-<name>-v<version>-<suffix>。"""
    instance_id = hashlib.sha256(container_name.encode("utf-8")).hexdigest()[:10] + "-" + container_name
    return f"aiwork-gateway:update-{instance_id}-v{version}-{suffix}"


BUILT_IMAGE = managed_tag("aiwork", CUR, "aabbccdd-xyz")
PREV_IMAGE = managed_tag("aiwork", PREV, "aabbccdd-base")


def iso_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def write_json_atomic(file_path, value):
    file_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = file_path.with_name(file_path.name + f".tmp-{time.time_ns()}")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    for attempt in range(40):
        try:
            os.replace(tmp, file_path)
            return
        except PermissionError:
            if attempt == 39:
                try:
                    tmp.unlink()
                except OSError:
                    pass
                raise
            time.sleep(0.01)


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


def whats_new_notes():
    return (
        f"本次更新 v{CUR}\n"
        "- 新增 <b>本次更新</b> 提示\n"
        '- 说明里的 <img src=x onerror="window.__rbXss = 1"> 与 '
        f"<script>window.__rbXss = 2</script> 必须按纯文本显示"
    )


class UpdateSource:
    def __init__(self):
        self.releases = []
        self.etag = '"rb-ui-etag-1"'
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
        self.etag = f'"rb-ui-{version}-{time.time_ns()}"'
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
            "currentVersion": CUR,
            "currentImage": BUILT_IMAGE,
            "currentImageId": "sha256:newimage",
            "previousVersion": PREV,
            "previousImage": PREV_IMAGE,
            "previousImageId": "sha256:oldimage",
            "whatsNew": {"version": CUR, "notes": whats_new_notes(), "appliedAt": iso_now()},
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
                        tmp.unlink()
                    except OSError:
                        pass
                    raise
                time.sleep(0.01)

    def write_once(self):
        with self.lock:
            self.state["heartbeatAt"] = iso_now()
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


def write_offline_executor(data_dir, base_state):
    state = dict(base_state)
    state["heartbeatAt"] = "2020-01-01T00:00:00.000Z"
    state["operation"] = None
    write_json_atomic(Path(data_dir) / "update-executor.json", state)


def write_staged_gateway_state(data_dir, notes):
    now = iso_now()
    staged_bytes = make_source_archive(NEXT)
    updates_dir = Path(data_dir) / "updates"
    updates_dir.mkdir(parents=True, exist_ok=True)
    (updates_dir / "staged-source.tar.gz").write_bytes(staged_bytes)
    write_json_atomic(Path(data_dir) / "update-state.json", {
        "schemaVersion": 1,
        "currentVersion": "1.3.0",
        "etag": '"rb-ui-gw"',
        "checkedAt": now,
        "lastSuccessAt": now,
        "latestVersion": NEXT,
        "latestTag": "v" + NEXT,
        "releaseNotes": notes,
        "releaseUrl": f"https://github.com/{REPO}/releases/tag/v{NEXT}",
        "publishedAt": now,
        "checkError": None,
        "staged": {
            "version": NEXT,
            "tag": "v" + NEXT,
            "sha256": hashlib.sha256(staged_bytes).hexdigest(),
            "bytes": len(staged_bytes),
            "preparedAt": now,
        },
        "download": {"status": "idle", "version": NEXT, "error": None, "startedAt": None, "finishedAt": None},
        "operation": None,
        "executor": {"online": False, "heartbeatAt": None},
        "previousVersion": None,
        "whatsNew": None,
        "pendingRequest": None,
    })


def refresh_update_status(page):
    page.locator('[data-tab="chat"]').click()
    page.locator('[data-tab="settings"]').click()


def wait_for_request(request_file, exclude_id=None, timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            req = json.loads(Path(request_file).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            req = None
        if req and req.get("id") and req.get("id") != exclude_id:
            return req
        time.sleep(0.05)
    raise AssertionError("等待回退请求文件写入超时")


def main():
    source = UpdateSource()
    with sync_playwright() as engine, TemporaryDirectory() as temp:
        router = ThreadingHTTPServer((HOST, 0), Router)
        Thread(target=router.serve_forever, daemon=True).start()
        data_dir = Path(temp)
        gw = Gateway(data_dir, router)
        gw.env.update({
            "UPDATE_SOURCE_API_BASE": source.base,
            "UPDATE_SOURCE_DOWNLOAD_BASE": source.base,
            "UPDATE_SOURCE_REPO": REPO,
            "UPDATE_CHECK_ENABLED": "0",
            "UPDATE_CHECK_STARTUP_DELAY_MS": "3600000",
            "UPDATE_CHECK_INTERVAL_MS": "3600000",
            "UPDATE_CHECK_MIN_INTERVAL_MS": "3600000",
            "UPDATE_CHECK_TIMEOUT_MS": "2000",
            "UPDATE_DOWNLOAD_TIMEOUT_MS": "10000",
            "UPDATE_EXECUTOR_OFFLINE_MS": "15000",
            "UPDATE_APPLY_PENDING_TIMEOUT_MS": "60000",
            # 模拟受管升级后网关进程运行 vCUR（新容器自带的构建版本，ADR-0027 版本口径）
            "GATEWAY_VERSION": CUR,
        })
        # 预置：执行器离线但记录了上一版本 v1.3.0 与保留镜像；同时有可更新版本 v1.3.2 与已准备更新包
        sim = ExecutorSim(data_dir)
        write_offline_executor(data_dir, sim.state)
        write_staged_gateway_state(data_dir, "发现新版本 v1.3.2\n- 更新说明 <b>不得作为 HTML</b>")
        token = gw.keys["admin"]["token"]
        request_file = data_dir / "update-request.json"
        browser = engine.chromium.launch()
        ctx = page = None
        try:
            with gw.running():
                ctx = browser.new_context()
                page = ctx.new_page()
                page.set_default_timeout(8000)
                errors = []
                page.on("pageerror", lambda err: errors.append(err.name))
                page.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
                page.add_init_script("window.__rbXss = 0;")
                page.add_init_script("localStorage.setItem('aw_api_key'," + json.dumps(token) + ");")
                page.add_init_script(
                    "localStorage.setItem('aw_update_last_seen_version'," + json.dumps(CUR) + ");"
                    "localStorage.setItem('aw_update_notified_v" + NEXT + "','1');"
                )
                page.goto(gw.url)
                page.locator('[data-tab="settings"]').click()
                section = page.locator("#updateSection")
                expect(section).to_be_visible()

                # ===== 场景 A：执行器离线但存在上一版本 → 不出现假回退按钮，只给手动升级命令 =====
                expect(page.locator("#updCurrentVersion")).to_have_text("v" + CUR)
                expect(page.locator("#updExecutorState")).to_contain_text("离线")
                expect(page.locator("#updPrevVersion")).to_have_text("v" + PREV)
                expect(page.locator("#updManualUpgrade")).to_be_visible()
                expect(page.locator("#updManualCmd")).to_have_text(MANUAL_CMD)
                expect(page.locator("#updManualCmdUpdater")).to_have_text(MANUAL_CMD_UPDATER)
                expect(page.locator("#updCopyManualCmd")).to_be_visible()
                expect(page.locator("#updCopyManualCmdUpdater")).to_be_visible()
                expect(page.locator("#updManualHint")).to_contain_text("回退")
                expect(page.locator("#updRollbackRow")).to_be_hidden()
                expect(page.locator("#updRollbackBtn")).to_be_hidden()
                expect(page.locator("#updApplyBtn")).to_be_hidden()
                expect(page.locator("#rollbackConfirm")).to_be_hidden()
                assert not request_file.exists(), "离线降级不得写入任何请求文件"
                print("  ✓ 离线降级：存在上一版本也不出现回退按钮 / 仅显示手动升级命令")

                # ===== 场景 B：执行器在线 → 应用/回退入口并存，弹窗与确认框互斥 =====
                sim.start_heartbeat(0.4)
                sim.write_once()
                refresh_update_status(page)
                expect(page.locator("#updExecutorState")).to_contain_text("在线", timeout=6000)
                expect(page.locator("#updManualUpgrade")).to_be_hidden()
                rollback_btn = page.locator("#updRollbackBtn")
                apply_btn = page.locator("#updApplyBtn")
                expect(rollback_btn).to_be_visible()
                expect(rollback_btn).to_be_enabled()
                expect(rollback_btn).to_have_text("回退到 v" + PREV)
                expect(page.locator("#updRollbackRow")).to_be_visible()
                expect(page.locator("#updRollbackMsg")).to_contain_text("保留上一版本 v" + PREV)
                expect(apply_btn).to_be_visible()
                expect(apply_btn).to_be_enabled()
                expect(apply_btn).to_have_text("应用更新到 v" + NEXT)

                # 本次更新说明纯文本安全显示（当前 v1.3.1）
                wn = page.locator("#updWhatsNewWrap")
                expect(wn).to_be_visible()
                expect(page.locator("#updWhatsNewTitle")).to_contain_text("本次更新 · v" + CUR)
                notes_el = page.locator("#updWhatsNewNotes")
                notes_text = notes_el.text_content()
                assert "<b>本次更新</b>" in notes_text and '<img src=x onerror="window.__rbXss = 1">' in notes_text, notes_text
                assert notes_el.locator("b").count() == 0 and notes_el.locator("img").count() == 0
                expect(page.locator("#whatsNewModal")).to_be_hidden()
                expect(page.locator("#updateModal")).to_be_hidden()

                # 应用确认框与回退确认框互斥
                apply_btn.click()
                confirm_apply = page.locator("#applyConfirm")
                expect(confirm_apply).to_be_visible()
                expect(page.locator("#rollbackConfirm")).to_be_hidden()
                page.locator("#applyConfirmCancel").click()
                expect(confirm_apply).to_be_hidden()
                assert not request_file.exists(), "取消应用确认不得写入请求文件"

                # 「发现新版本」弹窗与回退确认框互不重叠
                page.locator("#updShowNotice").click()
                update_modal = page.locator("#updateModal")
                expect(update_modal).to_be_visible()
                expect(page.locator("#rollbackConfirm")).to_be_hidden()
                page.locator("#updateModalLater").click()
                expect(update_modal).to_be_hidden()

                # 点击回退 → 确认框（说明重启/短暂中断/在途请求/失败恢复）；取消无请求
                rollback_btn.click()
                confirm = page.locator("#rollbackConfirm")
                expect(confirm).to_be_visible()
                expect(confirm_apply).to_be_hidden()
                expect(update_modal).to_be_hidden()
                expect(page.locator("#whatsNewModal")).to_be_hidden()
                expect(page.locator("#rollbackConfirmTitle")).to_contain_text("确认回退")
                meta = page.locator("#rollbackConfirmMeta")
                expect(meta).to_contain_text("当前版本 v" + CUR)
                expect(meta).to_contain_text("回退到上一版本 v" + PREV)
                expect(meta).to_contain_text("当前在途请求数：0")
                warn = page.locator("#rollbackConfirmWarn")
                expect(warn).to_contain_text("重启")
                expect(warn).to_contain_text("短暂中断")
                expect(warn).to_contain_text("在途请求可能超时")
                expect(warn).to_contain_text("自动恢复")
                expect(warn).to_contain_text("互换")
                expect(warn).to_contain_text("自动刷新版本")
                page.locator("#rollbackConfirmCancel").click()
                expect(confirm).to_be_hidden()
                assert not request_file.exists(), "取消回退确认不得写入请求文件"
                print("  ✓ 在线：回退按钮与确认框（版本/在途数/重启与恢复提示）/ 与应用确认框和弹窗互斥 / 取消无请求")

                # ===== 场景 C：确认回退 → 原子请求文件 → 进行中禁用冲突操作与阶段进度 =====
                rollback_btn.click()
                expect(confirm).to_be_visible()
                page.locator("#rollbackConfirmOk").click()
                expect(confirm).to_be_hidden()
                req = wait_for_request(request_file)
                assert req["action"] == "rollback" and req["targetVersion"] == PREV, req
                assert req["id"].startswith("req-"), req
                req_id = req["id"]

                expect(page.locator("#updStatusText")).to_contain_text("正在回退到 v" + PREV, timeout=5000)
                expect(page.locator("#updStatusText")).to_contain_text("等待执行器接手")
                expect(page.locator("#updRollbackMsg")).to_contain_text("正在回退到 v" + PREV)
                expect(page.locator("#updRollbackMsg")).to_contain_text("等待执行器接手")
                expect(page.locator("#updApplyMsg")).to_contain_text("回退进行中")
                expect(page.locator("#updCheckNow")).to_be_disabled()
                expect(page.locator("#updDownloadBtn")).to_be_disabled()
                expect(rollback_btn).to_be_disabled()
                expect(rollback_btn).to_have_text("回退进行中…")
                expect(apply_btn).to_be_disabled()
                expect(apply_btn).to_have_text("回退进行中…")
                expect(page.locator("#dashUpdateBadge")).to_contain_text("回退进行中")

                # 执行器接手：阶段进度展示，当前版本尚未变化
                started = iso_now()
                sim.update(operation={
                    "id": req_id, "action": "rollback", "targetVersion": PREV, "status": "running",
                    "phase": "replacing", "message": "正在优雅停止并替换网关容器",
                    "startedAt": started, "finishedAt": None, "rolledBack": False,
                })
                expect(page.locator("#updStatusText")).to_contain_text("回退到 v" + PREV, timeout=5000)
                expect(page.locator("#updStatusText")).to_contain_text("停止并替换容器")
                expect(page.locator("#updStatusText")).to_contain_text("网关可能短暂不可用")
                expect(page.locator("#updRollbackMsg")).to_contain_text("停止并替换容器")
                expect(page.locator("#updCurrentVersion")).to_have_text("v" + CUR)
                expect(page.locator("#updCheckNow")).to_be_disabled()
                expect(rollback_btn).to_be_disabled()
                expect(apply_btn).to_be_disabled()
                print("  ✓ 回退确认写入 action=rollback 请求 / 进行中禁用检查、下载、应用、回退并展示阶段进度")

                # ===== 场景 D：回退健康检查失败并恢复回退前容器 → 可读失败、版本不变、可重试 =====
                failed_at = iso_now()
                sim.update(operation={
                    "id": req_id, "action": "rollback", "targetVersion": PREV, "status": "failed",
                    "phase": "waiting_healthy",
                    "message": "回退到 v" + PREV + " 失败：新容器健康检查未通过（unhealthy）；已恢复回退前容器 <img src=x onerror=\"window.__rbXss = 9\">",
                    "startedAt": started, "finishedAt": failed_at, "rolledBack": True, "backupContainer": None,
                })
                expect(page.locator("#updStatusText")).to_contain_text("上次回退失败（已恢复回退前容器）", timeout=6000)
                expect(page.locator("#dashUpdateBadge")).to_contain_text("回退失败（已恢复）")
                rb_err = page.locator("#updRollbackError")
                expect(rb_err).to_be_visible()
                expect(rb_err).to_contain_text("上次回退失败")
                expect(rb_err).to_contain_text("健康检查未通过")
                expect(rb_err).to_contain_text("已恢复回退前容器")
                err_text = rb_err.text_content()
                assert '<img src=x onerror="window.__rbXss = 9">' in err_text, err_text
                assert rb_err.locator("img").count() == 0, "回退失败原因必须按纯文本渲染"
                expect(page.locator("#updRollbackError")).to_be_visible()
                expect(page.locator("#updApplyError")).to_be_hidden(), "回退失败不得混入应用失败提示"
                expect(page.locator("#updCurrentVersion")).to_have_text("v" + CUR)
                expect(page.locator("#updPrevVersion")).to_have_text("v" + PREV)
                expect(wn).to_be_visible()
                expect(rollback_btn).to_be_enabled()
                expect(rollback_btn).to_have_text("回退到 v" + PREV)
                expect(apply_btn).to_be_enabled()
                expect(apply_btn).to_have_text("应用更新到 v" + NEXT)
                expect(page.locator("#updCheckNow")).to_be_enabled()
                expect(page.locator("#updDownloadBtn")).to_be_disabled()
                expect(page.locator("#updDownloadBtn")).to_have_text("已准备更新包")
                print("  ✓ 回退失败：展示恢复原因与版本不变 / 不混入应用失败 / 冲突按钮恢复可用可重试")

                # ===== 场景 E：重试成功 → 版本互换、清空本次更新说明、可再切回 =====
                rollback_btn.click()
                expect(confirm).to_be_visible()
                page.locator("#rollbackConfirmOk").click()
                expect(confirm).to_be_hidden()
                req2 = wait_for_request(request_file, exclude_id=req_id)
                assert req2["action"] == "rollback" and req2["targetVersion"] == PREV, req2
                req2_id = req2["id"]
                expect(page.locator("#updStatusText")).to_contain_text("正在回退到 v" + PREV, timeout=5000)
                expect(rb_err).to_be_hidden()

                finished = iso_now()
                boot_before_success = page.evaluate("performance.timeOrigin")
                sim.update(
                    operation={
                        "id": req2_id, "action": "rollback", "targetVersion": PREV, "status": "succeeded",
                        "phase": "done", "message": "已回退到 v" + PREV,
                        "startedAt": iso_now(), "finishedAt": finished, "rolledBack": False, "backupContainer": None,
                    },
                    currentVersion=PREV,
                    currentImage=PREV_IMAGE,
                    currentImageId="sha256:oldimage",
                    previousVersion=CUR,
                    previousImage=BUILT_IMAGE,
                    previousImageId="sha256:newimage",
                    whatsNew=None,
                    handledRequestIds=[req_id, req2_id],
                )
                # 回退成功会替换容器：以 vPREV 进程重启网关夹具，模拟新容器里的网关自报回退后版本
                gw.env["GATEWAY_VERSION"] = PREV
                gw.stop()
                gw.start()
                page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
                # 回退成功且版本变化后页面自动刷新一次（保留软件更新视图）
                page.wait_for_function(
                    "t => performance.timeOrigin !== t", arg=boot_before_success, timeout=8000
                )
                expect(page.locator("#updateSection")).to_be_visible()
                expect(page.locator("#updCurrentVersion")).to_have_text("v" + PREV, timeout=6000)
                expect(page.locator("#updPrevVersion")).to_have_text("v" + CUR)
                expect(page.locator("#updStatusText")).to_contain_text("已回退到 v" + PREV)
                expect(page.locator("#updRollbackMsg")).to_contain_text("已回退到 v" + PREV)
                expect(rollback_btn).to_be_enabled()
                expect(rollback_btn).to_have_text("回退到 v" + CUR)
                expect(apply_btn).to_be_enabled()
                expect(apply_btn).to_have_text("应用更新到 v" + NEXT)
                expect(rb_err).to_be_hidden()
                expect(page.locator("#updApplyError")).to_be_hidden()
                expect(page.locator("#updCheckNow")).to_be_enabled()
                expect(wn).to_be_hidden(), "回退后不得展示不合当前版本的本次更新说明"
                expect(page.locator("#whatsNewModal")).to_be_hidden()
                expect(page.locator("#updateModal")).to_be_hidden()
                assert page.locator("#updWhatsNewNotes").text_content() == "", "旧版本说明文本不得残留"
                boot_after = page.evaluate("performance.timeOrigin")
                page.wait_for_timeout(700)
                assert page.evaluate("performance.timeOrigin") == boot_after, "版本未再变化时不得循环刷新"
                assert boot_after != boot_before_success
                print("  ✓ 回退成功：当前/上一版本互换、清空并隐藏本次更新、自动刷新一次、可再次切回与继续应用新版本")

                # 再切回 v1.3.1：确认框显示互换后的版本，确认后写入新的回退请求
                rollback_btn.click()
                expect(confirm).to_be_visible()
                expect(meta).to_contain_text("当前版本 v" + PREV)
                expect(meta).to_contain_text("回退到上一版本 v" + CUR)
                expect(confirm_apply).to_be_hidden()
                page.locator("#rollbackConfirmOk").click()
                expect(confirm).to_be_hidden()
                req3 = wait_for_request(request_file, exclude_id=req2_id)
                assert req3["action"] == "rollback" and req3["targetVersion"] == CUR, req3
                expect(page.locator("#updStatusText")).to_contain_text("正在回退到 v" + CUR, timeout=5000)
                expect(rollback_btn).to_be_disabled()

                assert page.evaluate("window.__rbXss") == 0, "更新说明中的脚本不得执行"
                assert not errors, errors
                print("  ✓ 再次切回：可对互换后的上一版本发起回退请求，未执行任何脚本")
                print("✓ 浏览器验收：回退入口离线降级、确认框互斥、进度禁用、失败恢复与成功版本互换（工单 05）")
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
