'use strict';
const { StringDecoder } = require('node:string_decoder');

// CR 自身已是换行：即便终帧以 CR CR 结束也立即派发。若下一块以 LF 开头，
// 只消费这个配对的 LF，不把跨块 CRLF 误当成空行。
function createSseDecoder(onBlock) {
  const utf8 = new StringDecoder('utf8');
  let afterCR = false;
  let line = '';
  let lines = [];
  function feed(text) {
    if (!text) return;
    let start = afterCR && text[0] === '\n' ? 1 : 0;
    afterCR = text.endsWith('\r');
    for (let i = start; i < text.length; i++) {
      if (text[i] !== '\r' && text[i] !== '\n') continue;
      line += text.slice(start, i);
      if (line) lines.push(line);
      else if (lines.length) {
        onBlock(lines.join('\n'));
        lines = [];
      }
      line = '';
      if (text[i] === '\r' && text[i + 1] === '\n') i++;
      start = i + 1;
    }
    line += text.slice(start);
  }
  return {
    write(chunk) { feed(utf8.write(chunk)); },
    end() {
      feed(utf8.end());
      // 兼容末尾没有空行的上游，只处理收到的内容，不补造终帧。
      if (line) lines.push(line);
      if (lines.length) onBlock(lines.join('\n'));
    },
  };
}

module.exports = { createSseDecoder };
