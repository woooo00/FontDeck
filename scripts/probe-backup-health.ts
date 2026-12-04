import fs from "node:fs";
import path from "node:path";

import { parseFontFile } from "../packages/font-core/src/parse.js";

const dir = path.join(process.env.LOCALAPPDATA ?? "", "FontDeck", "backup");
for (const f of fs.readdirSync(dir)) {
  const p = path.join(dir, f);
  const r: any = parseFontFile(p, "user");
  if (r.error) {
    console.log(`${f} → 解析失败：${r.error}`);
  } else {
    const f0 = r.faces[0];
    console.log(
      `${f} → ${r.faces.map((x: any) => x.family + "/" + x.subfamily).join(" , ")}` +
        ` | ${f0.glyphCount} 个字形 | hasCJK=${f0.hasCJK}`
    );
  }
}
