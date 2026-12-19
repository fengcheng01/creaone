import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';

const source = readFileSync(new URL('../assets/brand/creaone.svg', import.meta.url), 'utf8');
function render(size, svg = source) {
  return new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng();
}

function encodeIco(sizes, renderFrame) {
  const directory = Buffer.alloc(6 + 16 * sizes.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  let offset = directory.length;
  const frames = sizes.map((size, index) => {
    const png = renderFrame(size);
    const entry = 6 + index * 16;
    directory[entry] = directory[entry + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
    return png;
  });
  return Buffer.concat([directory, ...frames]);
}

// Windows 任务栏的小尺寸档收紧透明留白，并把纸燕略微放大；48 px 以上保持原始造型。
const compactTaskbarSource = source
  .replace('viewBox="0 0 512 512"', 'viewBox="6 6 500 500"')
  .replace('<g id="swift">', '<g id="swift" transform="translate(256 256) scale(1.08) translate(-256 -256)">');
const taskbarSizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const compactTaskbarSizes = new Set([16, 20, 24, 32, 40]);

// Windows 托盘单独使用无底板、粗轮廓的简化纸燕，避免把应用图标缩小后失去辨识度。
const windowsTraySvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <g fill="#171513" stroke="#171513" stroke-width="28" stroke-linejoin="round">
    <path d="M 42 112 210 168 338 42 294 250 220 290Z"/>
    <path d="M 42 386 228 244 326 256 110 466 176 350Z"/>
    <path d="M 110 466 228 244 326 180 Q 368 150 404 182 L 440 222 370 250 292 332 200 360Z"/>
    <path d="M 400 224 406 178 476 196Z"/>
  </g>
  <path fill="#FFF8E8" d="M 42 112 210 168 338 42 294 250 220 290Z"/>
  <path fill="#D9BE91" d="M 210 168 338 42 268 226 220 290Z"/>
  <path fill="#E25B34" d="M 42 386 228 244 326 256 110 466 176 350Z"/>
  <path fill="#FFF8E8" d="M 110 466 228 244 326 180 Q 368 150 404 182 L 440 222 370 250 292 332 200 360Z"/>
  <path fill="#D9BE91" d="M 110 466 254 286 370 250 292 332 200 360Z"/>
  <path fill="#F3A03B" d="M 400 224 406 178 476 196Z"/>
</svg>`;
const traySizes = [16, 20, 24, 32, 40, 48];

mkdirSync(new URL('../build/', import.meta.url), { recursive: true });
writeFileSync(new URL('../build/icon.png', import.meta.url), render(512));
writeFileSync(new URL('../assets/brand/app-icon.png', import.meta.url), render(512));
writeFileSync(new URL('../build/icon.ico', import.meta.url), encodeIco(
  taskbarSizes,
  size => render(size, compactTaskbarSizes.has(size) ? compactTaskbarSource : source),
));

// macOS 菜单栏按系统明暗着色，使用无底板的轮廓，并保留双倍分辨率版本。
const silhouette = source.replace(/<g id="tile">[\s\S]*?<\/g>/, '').replace(/fill="[^"]*"/g, 'fill="black"')
  .replace('viewBox="0 0 512 512"', 'viewBox="60 60 400 400"');
for (const scale of [1, 2]) {
  const suffix = scale === 1 ? '' : '@2x';
  writeFileSync(new URL('../assets/brand/trayTemplate' + suffix + '.png', import.meta.url), render(18 * scale, silhouette));
}
writeFileSync(new URL('../assets/brand/tray.png', import.meta.url), render(32));
writeFileSync(new URL('../assets/brand/tray-win.ico', import.meta.url), encodeIco(traySizes, size => render(size, windowsTraySvg)));
