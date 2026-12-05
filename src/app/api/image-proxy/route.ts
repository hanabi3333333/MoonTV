import { NextResponse } from 'next/server';

export const runtime = 'edge';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

// 上游取图失败时返回占位图，保证 <img> 永远不出现破图标 + alt 文本
const FALLBACK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e8edf2"/><stop offset="1" stop-color="#cdd6e0"/></linearGradient></defs>
<rect width="300" height="450" fill="url(#g)"/>
<g fill="none" stroke="#94a3b8" stroke-width="6" stroke-linecap="round" stroke-linejoin="round">
<rect x="92" y="176" width="116" height="98" rx="10"/>
<circle cx="150" cy="225" r="26"/>
<path d="M112 176l-14-18h104l-14 18"/>
</g>
<text x="150" y="312" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#64748b">暂无海报</text>
</svg>`;

const CACHE_HEADERS = {
  'Cache-Control': 'public, max-age=86400, s-maxage=604800',
  'CDN-Cache-Control': 'public, s-maxage=604800',
  'Vercel-CDN-Cache-Control': 'public, s-maxage=604800',
};

// 失败响应绝不缓存。原先占位图带 max-age=60，上游一次偶发超时就会被浏览器 /
// CDN 固化一分钟，表现正是「第一次打开没海报，刷新一下才出现」。
const NO_STORE_HEADERS = {
  'Content-Type': 'image/svg+xml; charset=utf-8',
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  'CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
  Pragma: 'no-cache',
};

const UPSTREAM_TIMEOUT_MS = 4000;
const MAX_ATTEMPTS = 2;
const MIN_IMAGE_BYTES = 128;

function fallback(): Response {
  // 必须用非 2xx：返回 200 + 占位 SVG 会被 <img> 当成「加载成功」而触发 onLoad，
  // 前端就再也没有机会自动重试，偶发失败直接固化成「暂无海报」，只能靠刷新解决。
  // 502 会触发 onError，前端换 URL 重试一次，仍失败才降级到本地占位图。
  return new Response(FALLBACK_SVG, { status: 502, headers: NO_STORE_HEADERS });
}

/** 阻断内网 / 云元数据地址，避免该端点被当作 SSRF 跳板 */
function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return true;
  }

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  // URL.hostname 对 IPv6 保留冒号，且不带端口；此处一律拦截
  return host.includes(':');
}

/** 豆瓣图床必须带豆瓣 Referer，其它站点回落到自身 origin */
function refererFor(url: URL): string {
  return /(^|\.)(douban|doubanio)\.com$/.test(url.hostname)
    ? 'https://movie.douban.com/'
    : `${url.protocol}//${url.host}/`;
}

function hasMagic(bytes: Uint8Array, magic: number[], offset = 0): boolean {
  return magic.every((b, i) => bytes[offset + i] === b);
}

/** 校验响应体确实是图片，防止豆瓣 418 把十几字节的错误页伪装成 image/jpeg 后被长期缓存 */
function looksLikeImage(bytes: Uint8Array, contentType: string): boolean {
  if (contentType === 'image/svg+xml') {
    const head = new TextDecoder().decode(bytes.slice(0, 64));
    return /^\s*(<\?xml|<svg)/i.test(head);
  }

  if (hasMagic(bytes, [0xff, 0xd8, 0xff])) return true; // JPEG
  if (hasMagic(bytes, [0x89, 0x50, 0x4e, 0x47])) return true; // PNG
  if (hasMagic(bytes, [0x47, 0x49, 0x46, 0x38])) return true; // GIF
  if (hasMagic(bytes, [0x42, 0x4d])) return true; // BMP
  if (hasMagic(bytes, [0x52, 0x49, 0x46, 0x46]) && hasMagic(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return true; // WEBP
  }
  if (hasMagic(bytes, [0x66, 0x74, 0x79, 0x70], 4)) return true; // AVIF / HEIF

  // 未知二进制格式：只要不是 HTML / JSON 错误页就放行，避免误杀小众图床
  const head = new TextDecoder().decode(bytes.slice(0, 32));
  return !/^\s*(<!doctype|<html|\{|<)/i.test(head);
}

type FetchedImage = { bytes: Uint8Array; contentType: string };
type FetchResult = { image: FetchedImage | null; retryable: boolean };

async function fetchImage(url: string, referer: string): Promise<FetchResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const imageResponse = await fetch(url, {
      signal: controller.signal,
      headers: {
        Referer: referer,
        'User-Agent': UA,
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      },
    });

    // 4xx 是图床明确拒绝（418 / 403 / 404），重试不会改变结果，别白等一个超时周期
    if (imageResponse.status >= 400 && imageResponse.status < 500) {
      return { image: null, retryable: false };
    }

    const contentType = (imageResponse.headers.get('content-type') || '')
      .split(';')[0]
      .trim()
      .toLowerCase();

    // 只要求声明为图片，具体是不是真图片交给下面的魔数/长度校验，
    // 避免固定白名单误杀小众图床（image/jpg、image/heic 等）
    if (!imageResponse.ok || !contentType.startsWith('image/')) {
      return { image: null, retryable: true };
    }

    const bytes = new Uint8Array(await imageResponse.arrayBuffer());
    // 内容确定不是图片（含 418 伪装成 image/jpeg 的 14B 错误页），重试无意义
    if (bytes.length < MIN_IMAGE_BYTES || !looksLikeImage(bytes, contentType)) {
      return { image: null, retryable: false };
    }

    return { image: { bytes, contentType }, retryable: false };
  } catch {
    // 超时 / 网络抖动才值得重试
    return { image: null, retryable: true };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const imageUrl = searchParams.get('url');

  if (!imageUrl) {
    return NextResponse.json({ error: 'Missing image URL' }, { status: 400 });
  }

  let target: URL;
  try {
    target = new URL(imageUrl);
  } catch {
    return fallback();
  }

  if (
    !['http:', 'https:'].includes(target.protocol) ||
    isBlockedHost(target.hostname)
  ) {
    return fallback();
  }

  const url = target.toString();
  const referer = refererFor(target);

  // 首屏并发取图时上游偶发抖动 / 超时，只对「可重试」的失败再试一次
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { image, retryable } = await fetchImage(url, referer);
    if (image) {
      return new Response(image.bytes, {
        status: 200,
        headers: new Headers({
          'Content-Type': image.contentType,
          ...CACHE_HEADERS,
        }),
      });
    }
    if (!retryable) break;
  }

  return fallback();
}
