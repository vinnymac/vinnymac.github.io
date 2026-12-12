import type { ImageMetadata } from 'astro';
import { getImage } from 'astro:assets';
import {
  defaultTreeAdapter as tree,
  html,
  parseFragment,
  serialize,
  type DefaultTreeAdapterTypes,
} from 'parse5';

// Import metadata for Astro's build pipeline while keeping the public URLs for
// feeds, original-size links, and browsers without picture support.
const originals = import.meta.glob<ImageMetadata>('/public/**/*.{jpg,jpeg,png}', {
  eager: true,
  import: 'default',
});

export function publicImage(url: string) {
  const image = originals[`/public${url}`];
  if (!image) throw new Error(`Missing public image: ${url}`);
  return image;
}

function* images(
  parent: DefaultTreeAdapterTypes.ParentNode,
): Generator<DefaultTreeAdapterTypes.Element> {
  for (const child of parent.childNodes) {
    if (!tree.isElementNode(child) || child.tagName === 'picture') continue;
    if (child.tagName === 'img') yield child;
    else yield* images(child);
  }
}

// Posts have a 640px text column. The About page shares its layout with the sidebar.
const sizes = {
  post: '(min-width: 670px) 640px, calc(100vw - 30px)',
  page: '(min-width: 1070px) 644px, (min-width: 960px) calc(66.667vw - 70px), (min-width: 685px) calc(58.333vw - 40px), calc(100vw - 40px)',
};

// Astro's image service is available during page rendering, after remark runs.
// Parse only content containing images, preserving inline links, titles and alt text.
export async function contentImages(
  markup: string,
  layout: 'post' | 'page' | 'feed',
  priority = false,
) {
  if (!markup.includes('<img')) return markup;
  const fragment = parseFragment(markup);
  const nodes = [...images(fragment)];
  await Promise.all(
    nodes.map(async (img, index) => {
      const attrs = Object.fromEntries(img.attrs.map(({ name, value }) => [name, value]));
      const url = attrs.src;
      if (!url || !attrs.alt?.trim()) throw new Error(`Expected an image URL and alt text: ${url}`);
      const eager = priority && index === 0;
      attrs.loading = eager ? 'eager' : 'lazy';
      attrs.decoding = 'async';
      if (eager) attrs.fetchpriority = 'high';

      if (url.startsWith('/') && /\.(jpe?g|png)$/i.test(url)) {
        const src = publicImage(url);
        attrs.width = String(src.width);
        attrs.height = String(src.height);
        if (layout !== 'feed') {
          await addSources(img, src, eager ? sizes[layout] : 'auto, ' + sizes[layout]);
        }
      }
      if (!attrs.width || !attrs.height) throw new Error(`Missing image dimensions: ${url}`);
      img.attrs = Object.entries(attrs).map(([name, value]) => ({ name, value }));
    }),
  );
  return serialize(fragment);
}

async function addSources(
  img: DefaultTreeAdapterTypes.Element,
  src: ImageMetadata,
  slotSize: string,
) {
  if (!img.parentNode) throw new Error('Cannot wrap a detached image');
  const picture = tree.createElement('picture', html.NS.HTML, []);
  const sources = await Promise.all(
    (['avif', 'webp'] as const).map(async (format) => {
      const image = await getImage({
        src,
        format,
        widths: [400, 640, 750, 960, 1280],
        quality: format === 'avif' ? 42 : 76,
      });
      return tree.createElement('source', html.NS.HTML, [
        { name: 'type', value: `image/${format}` },
        { name: 'sizes', value: slotSize },
        { name: 'srcset', value: image.srcSet.attribute },
      ]);
    }),
  );
  tree.insertBefore(img.parentNode, picture, img);
  tree.detachNode(img);
  for (const source of sources) tree.appendChild(picture, source);
  tree.appendChild(picture, img);
}

// Keep the square author portrait for summary cards. Large cards use a
// conventional JPEG that social crawlers can fetch without parsing <picture>.
export async function socialCard(url?: string) {
  if (!url) return undefined;
  if (url.startsWith('https://')) return { src: url };
  const src = publicImage(url);
  const width = 1200;
  const height = 630;
  if (src.width < width || src.height < height) {
    throw new Error(`Social image must be at least ${width}×${height}: ${url}`);
  }
  const card = await getImage({ src, width, height, fit: 'cover', format: 'jpg', quality: 82 });
  return { src: card.src, width, height };
}
