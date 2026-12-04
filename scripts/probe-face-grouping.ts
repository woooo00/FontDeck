/**
 * 统计：一个文件里装了几个字重（face）。
 * 这决定了「卸一个字重」到底会连带删掉多少东西。
 */
import fs from "node:fs";
import path from "node:path";

const idx = JSON.parse(fs.readFileSync("data/index.json", "utf-8"));
const faces: any[] = idx.faces ?? [];

const byFile = new Map<string, any[]>();
for (const f of faces) {
  const k = String(f.filePath).toLowerCase();
  if (!byFile.has(k)) byFile.set(k, []);
  byFile.get(k)!.push(f);
}

let multi = 0;
let max = 0;
let maxFile = "";
const ttc = [];
const samples = [];

for (const [k, list] of byFile) {
  if (list.length > 1) {
    multi++;
    if (list.length > max) {
      max = list.length;
      maxFile = k;
    }
    if (list.length >= 3 && samples.length < 8) {
      samples.push({
        file: path.basename(k),
        count: list.length,
        subs: list.map((x) => x.subfamily).slice(0, 10),
      });
    }
  }
  if (/\.ttc$|\.otc$/i.test(k)) ttc.push({ file: path.basename(k), count: list.length });
}

console.log("总 face:", faces.length);
console.log("不同文件:", byFile.size);
console.log("多字重文件数:", multi);
console.log("单文件最多字重:", max, "→", path.basename(maxFile));
console.log("\n样本（3 个以上字重的文件）:");
for (const s of samples) console.log(` ${s.file} → ${s.count} 个: ${s.subs.join(", ")}`);

console.log("\nTTC/OTC 文件:", ttc.length);
for (const t of ttc.slice(0, 10)) console.log(` ${t.file} → ${t.count} 个 face`);

/* 家族层面：一个家族平均几个文件 */
const fam = new Map<string, Set<string>>();
for (const f of faces) {
  const key = (f.family || "") + "|" + (f.familyZh || "");
  if (!fam.has(key)) fam.set(key, new Set());
  fam.get(key)!.add(String(f.filePath).toLowerCase());
}
const sizes = Array.from(fam.values()).map((s) => s.size);
console.log("\n家族数:", fam.size);
console.log("一个家族平均文件数:", (sizes.reduce((a, b) => a + b, 0) / sizes.length).toFixed(2));
console.log("多文件家族数:", sizes.filter((n) => n > 1).length);
