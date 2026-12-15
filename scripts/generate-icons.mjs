import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';

const source = readFileSync(new URL('../assets/brand/creaone.svg', import.meta.url), 'utf8');
function render(size, svg = source) {
  return new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng();
}

const sizes = [16, 24, 32, 48, 64, 128, 256];
const directory = Buffer.alloc(6 + 16 * sizes.length);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(sizes.length, 4);
let offset = directory.length;
const frames = sizes.map((size, index) => {
  const png = render(size);
  const entry = 6 + index * 16;
  directory[entry] = directory[entry + 1] = size % 256;
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(png.length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  offset += png.length;
  return png;
});

mkdirSync(new URL('../build/', import.meta.url), { recursive: true });
writeFileSync(new URL('../build/icon.png', import.meta.url), render(512));
writeFileSync(new URL('../build/icon.ico', import.meta.url), Buffer.concat([directory, ...frames]));

// macOS 菜单栏按系统明暗着色，使用无底板的轮廓，并保留双倍分辨率版本。
const silhouette = source.replace(/<g id="tile">[\s\S]*?<\/g>/, '').replace(/fill="[^"]*"/g, 'fill="black"')
  .replace('viewBox="0 0 512 512"', 'viewBox="60 60 400 400"');
for (const scale of [1, 2]) {
  const suffix = scale === 1 ? '' : '@2x';
  writeFileSync(new URL('../assets/brand/trayTemplate' + suffix + '.png', import.meta.url), render(18 * scale, silhouette));
}
writeFileSync(new URL('../assets/brand/tray.png', import.meta.url), render(32));
