/* 一键同步发版版本号：
 * 用法：
 *   node tools/bump-version.js              # 自动将 APP_VER 尾号 +1，SW CACHE +1
 *   node tools/bump-version.js 2026-08-05.1 # 指定新 APP_VER，SW CACHE 自动 +1
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const files = {
  index: path.join(ROOT, 'index.html'),
  app: path.join(ROOT, 'js', 'app.js'),
  sw: path.join(ROOT, 'sw.js'),
  readme: path.join(ROOT, 'README.md')
};

const appSrc = fs.readFileSync(files.app, 'utf8');
const swSrc = fs.readFileSync(files.sw, 'utf8');

const verMatch = appSrc.match(/const APP_VER = '([^']+)';/);
const cacheMatch = swSrc.match(/const CACHE = 'en-reader-v(\d+)';/);
if (!verMatch || !cacheMatch) {
  console.error('无法解析当前 APP_VER 或 sw.js CACHE');
  process.exit(1);
}

const oldVer = verMatch[1];
const oldCache = Number(cacheMatch[1]);
let newVer = process.argv[2];
if (!newVer) {
  const m = oldVer.match(/^(.*\.)(\d+)$/);
  if (!m) {
    console.error('当前 APP_VER 格式不支持自动递增，请手动传入新版本号:', oldVer);
    process.exit(1);
  }
  newVer = m[1] + (Number(m[2]) + 1);
}
const newCache = oldCache + 1;

// 1. index.html: 所有 ?v=... 与 window.__EXPECT_VER
let indexSrc = fs.readFileSync(files.index, 'utf8');
indexSrc = indexSrc.replace(/\?v=[0-9A-Za-z._-]+/g, '?v=' + newVer);
indexSrc = indexSrc.replace(/window\.__EXPECT_VER = '[^']+';/, "window.__EXPECT_VER = '" + newVer + "';");
fs.writeFileSync(files.index, indexSrc, 'utf8');

// 2. js/app.js: APP_VER
fs.writeFileSync(files.app, appSrc.replace(/const APP_VER = '[^']+';/, "const APP_VER = '" + newVer + "';"), 'utf8');

// 3. sw.js: CACHE
fs.writeFileSync(files.sw, swSrc.replace(/const CACHE = 'en-reader-v\d+';/, "const CACHE = 'en-reader-v" + newCache + "';"), 'utf8');

// 4. README.md: 当前版本
if (fs.existsSync(files.readme)) {
  const readmeSrc = fs.readFileSync(files.readme, 'utf8');
  const nextReadme = readmeSrc.replace(/当前版本 `[^`]+`/, '当前版本 `' + newVer + '`');
  if (nextReadme !== readmeSrc) fs.writeFileSync(files.readme, nextReadme, 'utf8');
}

console.log(`版本已同步: APP_VER ${oldVer} -> ${newVer} | SW CACHE v${oldCache} -> v${newCache}`);
