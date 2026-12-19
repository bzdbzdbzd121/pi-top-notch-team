/**
 * UTF-8 字节长度与裁剪原语（零依赖叶子模块，阶段 3 去重）。
 *
 * 统一 member-process 命令大小守卫、result-budget、tl-tools 回复预算、
 * message-coalescer 字节预算的计量单位（UTF-8 字节，不切码点/代理对）。
 */

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** 按 UTF-8 字节保留开头（不切断码点/代理对）。 */
export function clipTextToBytes(
  text: string,
  maxBytes: number
): { text: string; omittedChars: number } {
  if (utf8Bytes(text) <= maxBytes) return { text, omittedChars: 0 };
  const chars = [...text];
  let out = "";
  let bytes = 0;
  let index = 0;
  for (; index < chars.length; index++) {
    const size = utf8Bytes(chars[index]);
    if (bytes + size > maxBytes) break;
    out += chars[index];
    bytes += size;
  }
  return { text: out, omittedChars: chars.length - index };
}

/** 按 UTF-8 字节保留结尾。 */
function clipTailToBytes(text: string, maxBytes: number): { text: string; omittedChars: number } {
  if (utf8Bytes(text) <= maxBytes) return { text, omittedChars: 0 };
  const chars = [...text];
  let out = "";
  let bytes = 0;
  let index = chars.length - 1;
  for (; index >= 0; index--) {
    const size = utf8Bytes(chars[index]);
    if (bytes + size > maxBytes) break;
    out = chars[index] + out;
    bytes += size;
  }
  return { text: out, omittedChars: index + 1 };
}

/**
 * 把一段回复压进字节预算：保留开头（结论/产出路径）与结尾（结论/清单），
 * 中间省略并标注字符数。超预算时头占 60%、尾占 40%。预算小到连标记都
 * 放不下时直接硬切——**本函数保证输出不超预算**（多段均分依赖这一点）。
 */
export function truncateReplyPart(part: string, budgetBytes: number): string {
  const total = utf8Bytes(part);
  if (total <= budgetBytes) return part;
  // 标记本身也占字节，且省略字符数会变长：用 8 位数字的上界预留给足余量。
  const reserve = utf8Bytes("\n…（省略 99999999 字符，完整内容见归档文件）…\n");
  const usable = Math.max(0, budgetBytes - reserve);
  const head = clipTextToBytes(part, Math.floor(usable * 0.6));
  const tail = clipTailToBytes(part, usable - Math.floor(usable * 0.6));
  const omitted = head.omittedChars + tail.omittedChars;
  const composed = `${head.text}\n…（省略 ${omitted} 字符，完整内容见归档文件）…\n${tail.text}`;
  if (utf8Bytes(composed) <= budgetBytes) return composed;
  // 预算比标记还小：硬切保住不越界（总长上限优先于可读性）。
  return clipTextToBytes(composed, Math.max(0, budgetBytes)).text;
}
