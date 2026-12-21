"""浏览器回归：对话页应展示可点击展开/收起的思考过程，且正文正常流式输出。

运行：py -3.13 tests/test-chat-thinking-ui.py
"""
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from http.server import ThreadingHTTPServer

from playwright.sync_api import expect, sync_playwright

_spec = importlib.util.spec_from_file_location("browser_e2e", Path(__file__).with_name("browser-e2e.py"))
_e2e = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_e2e)
HOST, Router, Gateway = _e2e.HOST, _e2e.Router, _e2e.Gateway


class ThinkingRouter(Router):
    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append(body["model"])
        content = body.get("messages", [{}])[-1].get("content", "")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if content == "THINK":
            frames = [
                {"choices": [{"delta": {"role": "assistant", "content": None, "reasoning_content": "先分析问题。"}}]},
                {"choices": [{"delta": {"reasoning_content": "再检查约束。"}}]},
                {"choices": [{"delta": {"content": "最终答案。"}}]},
                {"choices": [{"delta": {}, "finish_reason": "stop"}],
                 "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}},
            ]
            for frame in frames:
                self.wfile.write(("data: " + json.dumps(frame, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self.wfile.write(b"data: [DONE]\n\n")
            return
        self.wfile.write(("data: " + json.dumps({
            "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}],
        }) + "\n\ndata: [DONE]\n\n").encode("utf-8"))


def main():
    with sync_playwright() as engine, TemporaryDirectory() as temp:
        router = ThreadingHTTPServer((HOST, 0), ThinkingRouter)
        Thread(target=router.serve_forever, daemon=True).start()
        gw = Gateway(Path(temp), router)
        gw.env["REASONING"] = "auto"
        browser = engine.chromium.launch()
        try:
            with gw.running():
                page = browser.new_page()
                page.set_default_timeout(5000)
                errors = []
                page.on("pageerror", lambda err: errors.append(err.name))
                page.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
                page.add_init_script("localStorage.setItem('aw_api_key'," + json.dumps(gw.keys["admin"]["token"]) + ")")
                page.goto(gw.url)
                page.locator("#input").fill("THINK")
                page.locator("#btnSend2").click()

                bot = page.locator("#msgs .row.bot").last
                expect(bot.locator("[data-body]")).to_contain_text("最终答案。")

                box = bot.locator("details.thinking-box")
                expect(box).to_be_visible()
                expect(box.locator("summary")).to_contain_text("思考过程")
                assert box.get_attribute("open") is None, "思考过程应默认收起"
                expect(box.locator(".thinking-content")).to_be_hidden()
                assert "先分析问题。" in box.locator(".thinking-content").text_content()
                assert "再检查约束。" in box.locator(".thinking-content").text_content()

                box.locator("summary").click()
                expect(box).to_have_attribute("open", "")
                expect(box.locator(".thinking-content")).to_be_visible()
                expect(box.locator(".thinking-content")).to_contain_text("先分析问题。再检查约束。")

                box.locator("summary").click()
                assert box.get_attribute("open") is None, "再次点击应收起思考过程"
                expect(box.locator(".thinking-content")).to_be_hidden()
                expect(bot.locator("[data-body]")).to_contain_text("最终答案。")
                assert not errors, errors
                print("✓ 对话页思考过程：默认收起、点击展开显示、再次点击收起，正文正常输出")
        finally:
            browser.close()
            router.shutdown()
            router.server_close()


if __name__ == "__main__":
    main()
