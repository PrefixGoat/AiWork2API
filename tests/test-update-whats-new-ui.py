"""浏览器回归：升级后「本次更新」弹窗（工单 06）。

运行：py -3.13 tests/test-update-whats-new-ui.py
不访问真实 GitHub、不调用真实 Docker：执行器状态与更新状态由测试写入数据卷文件模拟，
更新源指向本地不可达地址且关闭/延后自动检查，只验证真实浏览器中的可见行为。
"""

import importlib.util
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from http.server import ThreadingHTTPServer
from urllib.request import ProxyHandler, Request, build_opener

from playwright.sync_api import expect, sync_playwright

_spec = importlib.util.spec_from_file_location("browser_e2e", Path(__file__).with_name("browser-e2e.py"))
_e2e = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_e2e)
HOST, Router, Gateway = _e2e.HOST, _e2e.Router, _e2e.Gateway

ROOT = Path(__file__).resolve().parents[1]
CURRENT_PACKAGE_VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
LAST_SEEN_KEY = "aw_update_last_seen_version"


def bump_patch(version):
    major, minor, patch = (int(part) for part in version.split("."))
    return f"{major}.{minor}.{patch + 1}"


OLD_VERSION = CURRENT_PACKAGE_VERSION
NEW_VERSION = bump_patch(OLD_VERSION)
NEXT_VERSION = bump_patch(NEW_VERSION)


def iso_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def whats_new_notes(version):
    return (
        f"本次更新 v{version}\n"
        "- 新增 <b>本次更新</b> 提示\n"
        '- 说明里的 <img src=x onerror="window.__whatsNewXss = 1"> 与 '
        "<script>window.__whatsNewXss = 2</script> 必须按纯文本显示"
    )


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


def executor_state(current_version=None, whats_new=None, previous_version=None, operation=None):
    return {
        "schemaVersion": 1,
        "heartbeatAt": iso_now(),
        "pid": 99999,
        "containerName": "aiwork",
        "operation": operation,
        "currentVersion": current_version,
        "currentImage": None,
        "currentImageId": None,
        "previousVersion": previous_version,
        "previousImage": None,
        "previousImageId": None,
        "whatsNew": whats_new,
        "handledRequestIds": [],
    }


def write_executor(data_dir, **kwargs):
    write_json_atomic(data_dir / "update-executor.json", executor_state(**kwargs))


def write_gateway_state(data_dir, latest_version, notes):
    now = iso_now()
    write_json_atomic(data_dir / "update-state.json", {
        "schemaVersion": 1,
        "etag": '"whats-new-ui-etag"',
        "checkedAt": now,
        "lastSuccessAt": now,
        "latestVersion": latest_version,
        "latestTag": "v" + latest_version,
        "releaseNotes": notes,
        "releaseUrl": f"https://github.com/TestOwner/TestRepo/releases/tag/v{latest_version}",
        "publishedAt": now,
        "checkError": None,
        "staged": None,
        "download": {"status": "idle", "version": None, "error": None, "startedAt": None, "finishedAt": None},
        "operation": None,
        "executor": {"online": False, "heartbeatAt": None},
        "previousVersion": None,
        "whatsNew": None,
        "pendingRequest": None,
    })


def make_gateway(root, router):
    root.mkdir(parents=True, exist_ok=True)
    gw = Gateway(root, router)
    gw.env.update({
        "UPDATE_SOURCE_API_BASE": "http://127.0.0.1:1",
        "UPDATE_SOURCE_DOWNLOAD_BASE": "http://127.0.0.1:1",
        "UPDATE_SOURCE_REPO": "TestOwner/TestRepo",
        "UPDATE_CHECK_ENABLED": "1",
        "UPDATE_CHECK_STARTUP_DELAY_MS": "3600000",
        "UPDATE_CHECK_INTERVAL_MS": "3600000",
        "UPDATE_CHECK_MIN_INTERVAL_MS": "0",
        "UPDATE_CHECK_TIMEOUT_MS": "1000",
        "UPDATE_DOWNLOAD_TIMEOUT_MS": "1000",
        "UPDATE_EXECUTOR_OFFLINE_MS": "60000",
        "UPDATE_APPLY_PENDING_TIMEOUT_MS": "60000",
    })
    return gw


def open_page(browser, gw, seed_last_seen=None):
    ctx = browser.new_context()
    page = ctx.new_page()
    page.set_default_timeout(8000)
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
    page.add_init_script("window.__whatsNewXss = 0;")
    page.add_init_script("localStorage.setItem('aw_api_key'," + json.dumps(gw.keys["admin"]["token"]) + ");")
    if seed_last_seen is not None:
        page.add_init_script(
            "if (localStorage.getItem('" + LAST_SEEN_KEY + "') === null) "
            "localStorage.setItem('" + LAST_SEEN_KEY + "', " + json.dumps(seed_last_seen) + ");"
        )
    page.goto(gw.url)
    return ctx, page, errors


def last_seen(page):
    return page.evaluate("localStorage.getItem('" + LAST_SEEN_KEY + "')")


def test_new_browser_records_only(browser, root, router):
    """新浏览器（无任何历史记录）即使有当前版本说明也只记录当前版本，不弹历史说明。"""
    data_dir = root / "new-browser"
    write_executor(
        data_dir,
        current_version=NEW_VERSION,
        previous_version=OLD_VERSION,
        whats_new={"version": NEW_VERSION, "notes": whats_new_notes(NEW_VERSION), "appliedAt": iso_now()},
    )
    gw = make_gateway(data_dir, router)
    # 场景假设网关已运行 vNEW（受管升级后的新容器进程）
    gw.env["GATEWAY_VERSION"] = NEW_VERSION
    with gw.running():
        ctx, page, errors = open_page(browser, gw)
        try:
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            page.wait_for_function(
                "localStorage.getItem('" + LAST_SEEN_KEY + "') === " + json.dumps(NEW_VERSION)
            )
            expect(page.locator("#whatsNewModal")).to_be_hidden()
            expect(page.locator("#updateModal")).to_be_hidden()
            assert last_seen(page) == NEW_VERSION
            assert not errors, errors

            # 同浏览器刷新（版本未变化）仍不弹
            page.reload()
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            page.wait_for_timeout(300)
            expect(page.locator("#whatsNewModal")).to_be_hidden()
            assert last_seen(page) == NEW_VERSION
            assert not errors, errors
        finally:
            ctx.close()
    print("  ✓ 新浏览器只记录当前版本、不弹历史说明")


def test_first_open_after_upgrade_and_once(browser, root, router):
    """升级成功后首次打开弹出一次「本次更新」（纯文本安全），关闭后不再重复。"""
    data_dir = root / "upgrade"
    gw = make_gateway(data_dir, router)
    with gw.running():
        ctx, page, errors = open_page(browser, gw)
        try:
            # 升级前：旧版本无更新说明，浏览器只记录旧版本
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + OLD_VERSION)
            page.wait_for_function(
                "localStorage.getItem('" + LAST_SEEN_KEY + "') === " + json.dumps(OLD_VERSION)
            )
            expect(page.locator("#whatsNewModal")).to_be_hidden()
            assert not errors, errors

            # 模拟升级成功：执行器记录新版本与本次 Release 说明
            notes = whats_new_notes(NEW_VERSION)
            write_executor(
                data_dir,
                current_version=NEW_VERSION,
                previous_version=OLD_VERSION,
                whats_new={"version": NEW_VERSION, "notes": notes, "appliedAt": iso_now()},
                operation={
                    "id": "req-whats-new-01",
                    "action": "apply",
                    "targetVersion": NEW_VERSION,
                    "status": "succeeded",
                    "phase": "done",
                    "message": "已更新到 v" + NEW_VERSION,
                    "startedAt": iso_now(),
                    "finishedAt": iso_now(),
                    "rolledBack": False,
                },
            )

            # 升级成功会替换容器：以 vNEW 进程重启网关夹具，模拟新容器里的网关自报新版本
            gw.env["GATEWAY_VERSION"] = NEW_VERSION
            gw.stop()
            gw.start()

            # 升级后首次打开控制台 → 自动弹出「本次更新」
            page.reload()
            modal = page.locator("#whatsNewModal")
            expect(modal).to_be_visible()
            expect(page.locator("#whatsNewTitle")).to_contain_text("本次更新")
            expect(page.locator("#whatsNewTitle")).to_contain_text("v" + NEW_VERSION)
            expect(page.locator("#whatsNewMeta")).to_contain_text("v" + NEW_VERSION)

            notes_el = page.locator("#whatsNewNotes")
            notes_text = notes_el.text_content()
            assert "<b>本次更新</b>" in notes_text, notes_text
            assert '<img src=x onerror="window.__whatsNewXss = 1">' in notes_text, notes_text
            assert "<script>window.__whatsNewXss = 2</script>" in notes_text, notes_text
            assert notes_el.locator("img").count() == 0, "不得把说明解析为 HTML"
            assert notes_el.locator("b").count() == 0
            assert notes_el.locator("script").count() == 0
            assert page.evaluate("window.__whatsNewXss") == 0, "说明中的脚本不得执行"

            # 不与「发现新版本」弹窗/确认框同时出现
            expect(page.locator("#updateModal")).to_be_hidden()
            expect(page.locator("#applyConfirm")).to_be_hidden()

            # 确认/关闭后记录当前版本，不再重复
            page.locator("#whatsNewClose").click()
            expect(modal).to_be_hidden()
            assert last_seen(page) == NEW_VERSION, last_seen(page)
            page.reload()
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            page.wait_for_timeout(300)
            expect(page.locator("#whatsNewModal")).to_be_hidden()
            assert last_seen(page) == NEW_VERSION
            assert not errors, errors
        finally:
            ctx.close()
    print("  ✓ 升级后首次打开弹一次本次更新（纯文本安全）/ 关闭后不重复")


def test_missing_notes_stays_silent(browser, root, router):
    """当前版本说明缺失、版本不匹配或状态损坏时静默不弹、不报错。"""
    data_dir = root / "missing"
    gw = make_gateway(data_dir, router)
    # 场景假设网关已运行 vNEW；执行器记录损坏时按进程版本降级显示
    gw.env["GATEWAY_VERSION"] = NEW_VERSION
    with gw.running():
        # 1) 缺少 whatsNew
        write_executor(data_dir, current_version=NEW_VERSION, previous_version=OLD_VERSION, whats_new=None)
        ctx, page, errors = open_page(browser, gw, seed_last_seen=OLD_VERSION)
        try:
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            page.wait_for_timeout(300)
            expect(page.locator("#whatsNewModal")).to_be_hidden()
            assert not errors, errors
        finally:
            ctx.close()

        # 2) 说明版本与当前版本不匹配
        write_executor(
            data_dir,
            current_version=NEW_VERSION,
            previous_version=OLD_VERSION,
            whats_new={"version": OLD_VERSION, "notes": "旧版本说明", "appliedAt": iso_now()},
        )
        ctx, page, errors = open_page(browser, gw, seed_last_seen=OLD_VERSION)
        try:
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            page.wait_for_timeout(300)
            expect(page.locator("#whatsNewModal")).to_be_hidden()
            assert not errors, errors
        finally:
            ctx.close()

        # 3) 说明为空白
        write_executor(
            data_dir,
            current_version=NEW_VERSION,
            previous_version=OLD_VERSION,
            whats_new={"version": NEW_VERSION, "notes": "   ", "appliedAt": iso_now()},
        )
        ctx, page, errors = open_page(browser, gw, seed_last_seen=OLD_VERSION)
        try:
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            page.wait_for_timeout(300)
            expect(page.locator("#whatsNewModal")).to_be_hidden()
            assert not errors, errors
        finally:
            ctx.close()

        # 4) 执行器状态文件损坏：接口静默降级、不弹不报错（版本回退到进程自身的构建版本）
        (data_dir / "update-executor.json").write_text('{"heartbeatAt": broken', encoding="utf-8")
        ctx, page, errors = open_page(browser, gw, seed_last_seen=OLD_VERSION)
        try:
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            page.wait_for_timeout(300)
            expect(page.locator("#whatsNewModal")).to_be_hidden()
            assert not errors, errors
        finally:
            ctx.close()
    print("  ✓ 说明缺失 / 版本不匹配 / 空白 / 状态损坏均静默不弹")


def test_no_interference_with_new_version_modal(browser, root, router):
    """同时存在「本次更新」与「发现新版本」条件时不重叠，关闭后者后再显示前者。"""
    data_dir = root / "interplay"
    write_gateway_state(data_dir, NEXT_VERSION, "下一版本的更新说明")
    write_executor(
        data_dir,
        current_version=NEW_VERSION,
        previous_version=OLD_VERSION,
        whats_new={"version": NEW_VERSION, "notes": whats_new_notes(NEW_VERSION), "appliedAt": iso_now()},
    )
    gw = make_gateway(data_dir, router)
    # 场景假设网关已运行 vNEW（受管升级后的新容器进程）
    gw.env["GATEWAY_VERSION"] = NEW_VERSION
    with gw.running():
        ctx, page, errors = open_page(browser, gw, seed_last_seen=OLD_VERSION)
        try:
            update_modal = page.locator("#updateModal")
            whats_new_modal = page.locator("#whatsNewModal")
            expect(update_modal).to_be_visible()
            expect(whats_new_modal).to_be_hidden()

            # 关闭「发现新版本」后，本次更新再显示，二者不重叠
            page.locator("#updateModalLater").click()
            expect(update_modal).to_be_hidden()
            expect(whats_new_modal).to_be_visible()
            expect(page.locator("#whatsNewTitle")).to_contain_text("v" + NEW_VERSION)
            page.locator("#whatsNewOk").click()
            expect(whats_new_modal).to_be_hidden()
            assert last_seen(page) == NEW_VERSION

            # 刷新后两者都不再自动弹出
            page.reload()
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            page.wait_for_timeout(300)
            expect(page.locator("#whatsNewModal")).to_be_hidden()
            expect(page.locator("#updateModal")).to_be_hidden()
            assert not errors, errors
        finally:
            ctx.close()
    print("  ✓ 与「发现新版本」弹窗互不重叠/互相干扰")


def test_stale_staged_not_shown_as_pending(browser, root, router):
    """执行器已升级到新版本时，旧 staged 不得显示为待应用更新，徽标与状态必须为已是最新。"""
    data_dir = root / "stale-staged"
    data_dir.mkdir(parents=True, exist_ok=True)
    now = iso_now()
    staged_bytes = b"stale-staged-source-archive"
    updates_dir = data_dir / "updates"
    updates_dir.mkdir(parents=True, exist_ok=True)
    staged_path = updates_dir / "staged-source.tar.gz"
    staged_path.write_bytes(staged_bytes)
    write_json_atomic(data_dir / "update-state.json", {
        "schemaVersion": 1,
        "etag": '"stale-staged-etag"',
        "checkedAt": now,
        "lastSuccessAt": now,
        "latestVersion": NEW_VERSION,
        "latestTag": "v" + NEW_VERSION,
        "releaseNotes": "旧版本更新说明",
        "releaseUrl": f"https://github.com/TestOwner/TestRepo/releases/tag/v{NEW_VERSION}",
        "publishedAt": now,
        "checkError": None,
        "staged": {
            "version": NEW_VERSION,
            "tag": "v" + NEW_VERSION,
            "sha256": "c" * 64,
            "bytes": len(staged_bytes),
            "preparedAt": now,
        },
        "download": {"status": "idle", "version": NEW_VERSION, "error": None, "startedAt": now, "finishedAt": now},
        "operation": None,
        "executor": {"online": False, "heartbeatAt": None},
        "previousVersion": None,
        "whatsNew": None,
        "pendingRequest": None,
    })
    gw = make_gateway(data_dir, router)
    # 网关以 vNEW 进程运行（模拟受管升级后的新容器），随后执行器才落成功状态
    gw.env["GATEWAY_VERSION"] = NEW_VERSION
    with gw.running():
        # 网关先启动并读入 staged；随后执行器才落成功状态（新版本在线）
        write_executor(
            data_dir,
            current_version=NEW_VERSION,
            previous_version=OLD_VERSION,
            whats_new={"version": NEW_VERSION, "notes": whats_new_notes(NEW_VERSION), "appliedAt": now},
            operation={
                "id": "req-stale-staged-0001",
                "action": "apply",
                "targetVersion": NEW_VERSION,
                "status": "succeeded",
                "phase": "done",
                "message": "已更新到 v" + NEW_VERSION,
                "startedAt": now,
                "finishedAt": now,
                "rolledBack": False,
            },
        )
        ctx, page, errors = open_page(browser, gw)
        try:
            expect(page.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            expect(page.locator("#updStatusText")).to_contain_text("已是最新版本（v" + NEW_VERSION + "）")
            expect(page.locator("#dashUpdateBadge")).to_be_hidden()
            expect(page.locator("#updApplyRow")).to_be_hidden()
            expect(page.locator("#updApplyBtn")).to_be_hidden()
            expect(page.locator("#updDownloadBtn")).to_be_hidden()
            assert "待应用更新" not in page.locator("#updateSection").text_content()
            # 网关以 vNEW 进程启动：启动加载即自净过期 staged 元数据与源码包文件（新容器进程自净）
            assert not staged_path.exists(), "启动加载应清理过期 staged 源码包文件"
            disk_at_start = json.loads((data_dir / "update-state.json").read_text(encoding="utf-8"))
            assert disk_at_start.get("staged") is None, "启动加载应清理不再匹配的 staged 元数据"
            # GET /api/update/status 必须纯读：GET 前后状态文件与 updates 目录逐字节不变
            state_path = data_dir / "update-state.json"
            disk_state_before = state_path.read_bytes()
            updates_before = sorted(
                (p.name, p.read_bytes()) for p in updates_dir.iterdir() if p.is_file()
            )
            # 携带真实管理鉴权头 await 请求，断言实际响应而非 Promise 真值
            status_resp = page.evaluate(
                """async (token) => {
                    const r = await fetch('/api/update/status', {
                        cache: 'no-store',
                        headers: { Authorization: 'Bearer ' + token },
                    });
                    const text = await r.text();
                    let body = null;
                    try { body = JSON.parse(text); } catch (_) {}
                    return { status: r.status, body, text };
                }""",
                gw.keys["admin"]["token"],
            )
            assert status_resp["status"] == 200, status_resp
            status_body = status_resp["body"]
            assert isinstance(status_body, dict), status_resp
            assert status_body.get("staged") is None, status_body
            assert status_body.get("updateAvailable") is False, status_body
            assert status_body.get("relation") == "up_to_date", status_body
            assert status_body.get("currentVersion") == NEW_VERSION, status_body
            # 磁盘状态文件与整个更新目录在 GET 前后完全未变（GET 纯读）
            assert state_path.read_bytes() == disk_state_before, "GET 状态纯读不得改写 update-state.json"
            assert not staged_path.exists(), "过期 staged 源码包文件保持已清理状态"
            updates_after = sorted(
                (p.name, p.read_bytes()) for p in updates_dir.iterdir() if p.is_file()
            )
            assert updates_after == updates_before, "GET 状态纯读不得增删或修改 updates 目录文件"
            # 非 GET 路径（手动检查）触发清理过期 staged 源码包与元数据
            opener = build_opener(ProxyHandler({}))
            check_req = Request(
                gw.url + "/api/update/check",
                data=b"{}",
                headers={
                    "Authorization": "Bearer " + gw.keys["admin"]["token"],
                    "Content-Type": "application/json",
                },
                method="POST",
            )
            with opener.open(check_req, timeout=15) as check_resp:
                checked = json.loads(check_resp.read().decode("utf-8"))
            assert checked.get("staged") is None, checked
            for _ in range(60):
                if not staged_path.exists():
                    break
                time.sleep(0.05)
            assert not staged_path.exists(), "过期 staged 源码包文件应被非 GET 路径清理"
            disk = json.loads((data_dir / "update-state.json").read_text(encoding="utf-8"))
            assert disk.get("staged") is None, "过期 staged 元数据应被清理"
            assert not errors, errors
        finally:
            ctx.close()

        # 前端徽标兜底：即使接口残留 staged 但 updateAvailable=false，也不得显示「待应用更新」
        ctx2 = browser.new_context()
        page2 = ctx2.new_page()
        page2.set_default_timeout(8000)
        errors2 = []
        page2.on("pageerror", lambda err: errors2.append(str(err)))
        page2.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
        page2.add_init_script("localStorage.setItem('aw_api_key'," + json.dumps(gw.keys["admin"]["token"]) + ");")
        synthetic = {
            "ok": True,
            "currentVersion": NEW_VERSION,
            "updateCheckEnabled": True,
            "checking": False,
            "latestVersion": NEW_VERSION,
            "latestTag": "v" + NEW_VERSION,
            "updateAvailable": False,
            "relation": "up_to_date",
            "releaseNotes": "旧说明",
            "releaseUrl": None,
            "publishedAt": None,
            "checkedAt": now,
            "lastSuccessAt": now,
            "checkError": None,
            "staged": {"version": OLD_VERSION, "tag": "v" + OLD_VERSION, "sha256": "d" * 64, "bytes": 1, "preparedAt": now},
            "download": {"status": "idle", "version": None, "error": None, "startedAt": None, "finishedAt": None},
            "operation": None,
            "executor": {"online": False, "heartbeatAt": None},
            "previousVersion": None,
            "rollbackAvailable": False,
            "whatsNew": None,
            "activeRequests": 0,
        }
        page2.route(
            "**/api/update/status",
            lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps(synthetic)),
        )
        try:
            page2.goto(gw.url)
            expect(page2.locator("#updCurrentVersion")).to_have_text("v" + NEW_VERSION)
            expect(page2.locator("#updStatusText")).to_contain_text("已是最新版本（v" + NEW_VERSION + "）")
            expect(page2.locator("#dashUpdateBadge")).to_be_hidden()
            expect(page2.locator("#updateSection")).not_to_contain_text("待应用更新")
            assert not errors2, errors2
        finally:
            ctx2.close()
    print("  ✓ 升级完成/已是最新时旧 staged 不显示待应用（后端清理 + 前端徽标兜底）")


def main():
    with sync_playwright() as engine, TemporaryDirectory() as temp:
        router = ThreadingHTTPServer((HOST, 0), Router)
        Thread(target=router.serve_forever, daemon=True).start()
        browser = engine.chromium.launch()
        try:
            root = Path(temp)
            test_new_browser_records_only(browser, root, router)
            test_first_open_after_upgrade_and_once(browser, root, router)
            test_missing_notes_stays_silent(browser, root, router)
            test_no_interference_with_new_version_modal(browser, root, router)
            test_stale_staged_not_shown_as_pending(browser, root, router)
            print("✓ 浏览器验收：本次更新弹窗（新浏览器不弹 / 升级后弹一次 / 纯文本安全 / 缺失静默 / 不与发现新版本重叠 / 过期 staged 不显示待应用）")
        finally:
            browser.close()
            router.shutdown()
            router.server_close()


if __name__ == "__main__":
    main()
