import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { parse } from 'yaml';
import { Client, type ImageInput } from '../../src/sdk/index.ts';

// Draw synthetic panels in memory. No screenshots, files or network requests are needed.
function panel(side: 'left' | 'right', shade: number): ImageInput {
  const png = new PNG({ width: 400, height: 300 });
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const offset = (y * png.width + x) * 4;
      const navigation = side === 'left' ? x < 90 : x >= 310;
      png.data.fill(navigation ? shade : 240, offset, offset + 3);
      png.data[offset + 3] = 255;
    }
  }
  return { type: 'image', source: 'bytes', data: PNG.sync.write(png) };
}

const recipe = parse(readFileSync(new URL('recipe.yaml', import.meta.url), 'utf8'));
const client = new Client({ model: 'jev-1.16.0' });
const fields = ['context.reference', 'item.screenshot'];
const preview = client.preview(recipe, {
  context: { reference: panel('left', 60) },
  items: [{ screenshot: panel('left', 80) }, { screenshot: panel('right', 80) }],
}, { allowFields: fields, allowImages: fields });
console.log(JSON.stringify(preview, null, 2));
if (preview.status === 'failed') process.exitCode = 1;
