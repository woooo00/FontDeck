/*
 * 补回被摘掉却没删成文件的字体登记。
 *
 * 2026-12-04 17:44 那次卸载：先摘了 HKCU 登记，再删文件；文件被 Illustrator 占用，
 * 删除失败，于是留下「文件在字体目录里、系统却不认识它」的孤儿状态 ——
 * 重启后这三个 Arial 字重在 AI 里直接消失。
 */
import path from "node:path";

import { parseFontFile } from "../packages/font-core/src/parse.js";
import { makeRegName } from "../packages/win-font/src/installer.js";
import {
  addFontResource,
  broadcastFontChange,
  writeFontRegistryValue,
} from "../packages/win-font/src/win32.js";

const dir = path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "Windows", "Fonts");
const files = [
  "arialbd-a3f5a9f57339.ttf",
  "ariali-4ea08a3797eb.ttf",
  "arial-eec8b634e59c.ttf",
];

let written = 0;
for (const f of files) {
  const p = path.join(dir, f);
  const r: any = parseFontFile(p, "user");
  if (r.error) {
    console.log(`跳过 ${f}：${r.error}`);
    continue;
  }
  for (const face of r.faces) {
    const reg = makeRegName(face.family, face.subfamily);
    try {
      writeFontRegistryValue(reg, p);
      console.log(`登记  ${reg}  →  ${f}`);
      written++;
    } catch (e: any) {
      console.log(`登记失败 ${reg}：${e?.message ?? e}`);
    }
  }
  console.log(`  加载  AddFontResource=${addFontResource(p)}`);
}
broadcastFontChange();
console.log(`完成：写了 ${written} 个登记`);
