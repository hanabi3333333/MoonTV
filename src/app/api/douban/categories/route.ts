import { NextResponse } from 'next/server';

import { getCacheTime } from '@/lib/config';
import { DoubanItem, DoubanResult } from '@/lib/types';

interface DoubanCategoryApiResponse {
  total: number;
  items: Array<{
    id: string;
    title: string;
    card_subtitle: string;
    pic: {
      large: string;
      normal: string;
    };
    rating: {
      value: number;
    };
  }>;
}

async function fetchDoubanData(
  url: string
): Promise<DoubanCategoryApiResponse> {
  // 添加超时控制
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000); // 10秒超时

  // 设置请求选项，包括信号和头部
  const fetchOptions = {
    signal: controller.signal,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
      Referer: 'https://movie.douban.com/',
      Accept: 'application/json, text/plain, */*',
      Origin: 'https://movie.douban.com',
    },
  };

  try {
    // 尝试直接访问豆瓣API
    const response = await fetch(url, fetchOptions);
    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new Error(`HTTP error! Status: ${response.status}`);
    }

    return await response.json();
  } catch (error) {
    clearTimeout(timeoutId);
    throw error;
  }
}

export const runtime = 'edge';

// ==================== 动漫榜单 ====================
// 豆瓣 recent_hot/tv 的「动漫」池只有 22 部（total=22，翻页返回 0 条）。
// 前端原先用 setHasMore(list.length === 25) 判断是否继续无限滚动，22 !== 25
// 会立刻变成「已加载全部内容」，观感就是「动漫只显示 22 个」。
//
// 因此动漫改走 B 站番剧数据源。但部署环境（Vercel / Cloudflare / 海外出口）
// 访问 api.bilibili.com 常被风控（code=-352 / HTTP 412），旧实现会「静默」
// 降级回豆瓣，且降级结果按 cacheTime(默认 7200s) 被 CDN 长时间缓存，
// 于是偶发一次失败就会把 22 条结果固化很久，难以自查。
//
// 本版做四件事：
//   1. 三路取数：B 站索引 → B 站排行榜（不同端点）→ 豆瓣兜底
//   2. 响应头 X-Anime-Source + 返回体 source，一眼看出当前实际走哪个源
//   3. 降级结果只用 60s 短缓存，避免临时抖动被 CDN 固化
//   4. 返回真实 hasMore，前端不再靠硬编码 25 猜
//
// 可选环境变量：
//   ANIME_RANK_SOURCE = auto(默认) | index | rank | douban
//   ANIME_RANK_ORDER  = 0(热度) | 2(播放量,默认) | 3(最新)   仅 index 有效
//   ANIME_SEASON_TYPE = 1(番剧,默认) | 2(国创)
//   ANIME_RANK_PROXY  = 形如 https://your-proxy/?url= 的中转前缀；
//                       部署出口被 B 站风控时，可把请求转发到可访问的出口
const BILI_INDEX_API = 'https://api.bilibili.com/pgc/season/index/result';
const BILI_RANK_API = 'https://api.bilibili.com/pgc/web/rank/list';
// 与 douban/page.tsx 的 pageLimit: 25 保持一致，改这里必须同步改前端翻页步长
const ANIME_PAGE_SIZE = 25;
// 单次上游超时 4s：index 4s + rank 4s = 最坏 8s，必须小于 next-pwa 默认
// /api/* 规则的 networkTimeoutSeconds(10s)。否则 SW 会在 10s 时回退旧缓存
// （可能是「22 条」的降级响应），服务端算出的正确结果被直接丢弃。
const BILI_TIMEOUT_MS = 4000;
// 降级响应短缓存：上游恢复后最多 60s 就能自动切回 B 站
const DEGRADED_CACHE_SECONDS = 60;
const RANK_CACHE_MS = 5 * 60 * 1000;

const BILI_HEADERS = {
  Referer: 'https://www.bilibili.com/',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  Origin: 'https://www.bilibili.com',
};

// 索引接口与排行榜接口字段略有差异，统一用宽松结构映射
interface BiliAnimeItem {
  title: string;
  cover: string;
  score?: string; // index: "9.8"
  rating?: string; // rank: "8.8分"
  season_id: number;
  index_show?: string; // index: "全92话"
  new_ep?: { index_show?: string }; // rank: "更新至第1281话"
}

type AnimePage = {
  list: DoubanItem[];
  hasMore: boolean;
  source: 'bili-index' | 'bili-rank';
};

function getAnimeSource(): string {
  return (process.env.ANIME_RANK_SOURCE || 'auto').toLowerCase();
}

/**
 * 可选中转：把 B 站请求转发到部署环境能访问的出口。
 *
 * Cloudflare Pages / Workers 的机房 IP 被 api.bilibili.com 整段封锁（-412），
 * 换 UA、Referer、换端点都无效；Cloudflare 的 fetch 还会强制注入无法过滤的
 * cf-connecting-ip / cf-ipcountry / cf-worker 头。唯一可行的服务端解法就是把请求
 * 交给一个非 Cloudflare 出口的中转。
 *
 * 格式：ANIME_RANK_PROXY=https://your-proxy.example/?url=
 * 实际请求会变成 <proxy><encodeURIComponent(目标 URL)>，中转需原样返回 B 站的 JSON。
 */
function withProxy(url: string): string {
  const proxy = (process.env.ANIME_RANK_PROXY || '').trim();
  if (!proxy) return url;
  if (!/^https?:\/\//i.test(proxy)) {
    console.warn('[anime] ANIME_RANK_PROXY 不是 http(s) 地址，已忽略');
    return url;
  }
  return `${proxy}${encodeURIComponent(url)}`;
}

/** getCacheTime 读配置，在 edge 环境失败时不能拖垮整个榜单 */
async function safeCacheTime(): Promise<number> {
  try {
    return await getCacheTime();
  } catch {
    return 3600;
  }
}

function cleanAnimeTitle(title: string): string {
  return title
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/(中文配音|日语配音|普通话版|中配|日配|粤配)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function mapBiliItem(item: BiliAnimeItem): DoubanItem {
  const rateRaw = item.score || item.rating || '';
  const epShow = item.index_show || item.new_ep?.index_show || '';
  return {
    // bili: 前缀供 VideoCard 生成 B 站外链，避免误跳到豆瓣
    id: `bili:${item.season_id}`,
    title: cleanAnimeTitle(item.title || ''),
    // 原图约 1MB，用 B 站 CDN 缩略参数压到约 37KB；保留 http，由图片代理服务端取
    poster: item.cover ? `${item.cover}@480w_640h_1c.webp` : '',
    rate: rateRaw.match(/\d+(\.\d+)?/)?.[0] || '',
    // 必须锚定 19xx/20xx，否则「更新至第1281话」会被误识别成 1281 年
    year: epShow.match(/(19|20)\d{2}/)?.[0] || '',
  };
}

/** B 站接口被风控时 HTTP 仍是 200，必须同时校验 code 与结构 */
async function fetchBiliJson(url: string): Promise<any | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), BILI_TIMEOUT_MS);
  try {
    const response = await fetch(withProxy(url), {
      signal: controller.signal,
      headers: BILI_HEADERS,
    });
    if (!response.ok) return null;
    const json = await response.json();
    if (json?.code !== 0) return null; // -352 / -412 风控
    return json;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/** 主源：番剧索引，支持深分页（total 4000+） */
async function fromBiliIndex(
  start: number,
  limit: number
): Promise<AnimePage | null> {
  const order = process.env.ANIME_RANK_ORDER || '2';
  const seasonType = process.env.ANIME_SEASON_TYPE || '1';
  const page = Math.floor(start / limit) + 1;
  const url = `${BILI_INDEX_API}?st=${seasonType}&order=${order}&sort=0&page=${page}&season_type=${seasonType}&pagesize=${limit}&type=1`;
  const json = await fetchBiliJson(url);
  const raw = json?.data?.list;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  return {
    list: (raw as BiliAnimeItem[]).map(mapBiliItem),
    hasMore: Boolean(json.data.has_next) && raw.length > 0,
    source: 'bili-index',
  };
}

// 排行榜固定 100 条不分页，同一 isolate 内缓存 5 分钟，避免翻页重复拉取
let rankCache: { at: number; items: DoubanItem[] } | null = null;

/** 备用源：番剧排行榜（100 条，本地切片分页）。端点不同，风控策略也不同 */
async function fromBiliRank(
  start: number,
  limit: number
): Promise<AnimePage | null> {
  const seasonType = process.env.ANIME_SEASON_TYPE || '1';
  let items =
    rankCache && Date.now() - rankCache.at < RANK_CACHE_MS
      ? rankCache.items
      : null;

  if (!items) {
    const url = `${BILI_RANK_API}?day=3&season_type=${seasonType}`;
    const json = await fetchBiliJson(url);
    const raw = json?.data?.list ?? json?.result?.list;
    if (!Array.isArray(raw) || raw.length === 0) return null;
    items = (raw as BiliAnimeItem[]).map(mapBiliItem);
    rankCache = { at: Date.now(), items };
  }

  const slice = items.slice(start, start + limit);
  if (slice.length === 0) return null;
  return {
    list: slice,
    hasMore: start + limit < items.length,
    source: 'bili-rank',
  };
}

/** 返回 null 表示所有 B 站源都失败，由调用方降级回豆瓣原逻辑 */
async function resolveAnimePage(
  start: number,
  limit: number
): Promise<AnimePage | null> {
  const source = getAnimeSource();
  if (source === 'douban') return null;

  if (source === 'auto' || source === 'index') {
    const page = await fromBiliIndex(start, limit);
    if (page) return page;
    console.warn(`[anime] bili-index 不可用 (start=${start})`);
  }
  if (source === 'auto' || source === 'rank') {
    const page = await fromBiliRank(start, limit);
    if (page) return page;
    console.warn(`[anime] bili-rank 不可用 (start=${start})`);
  }
  return null;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);

  // 获取参数
  const kind = searchParams.get('kind') || 'movie';
  const category = searchParams.get('category');
  const type = searchParams.get('type');
  const pageLimit = parseInt(searchParams.get('limit') || '20');
  const pageStart = parseInt(searchParams.get('start') || '0');

  // 验证参数
  if (!kind || !category || !type) {
    return NextResponse.json(
      { error: '缺少必要参数: kind 或 category 或 type' },
      { status: 400 }
    );
  }

  if (!['tv', 'movie'].includes(kind)) {
    return NextResponse.json(
      { error: 'kind 参数必须是 tv 或 movie' },
      { status: 400 }
    );
  }

  if (pageLimit < 1 || pageLimit > 100) {
    return NextResponse.json(
      { error: 'pageSize 必须在 1-100 之间' },
      { status: 400 }
    );
  }

  if (pageStart < 0) {
    return NextResponse.json(
      { error: 'pageStart 不能小于 0' },
      { status: 400 }
    );
  }

  const isAnime = kind === 'tv' && type === 'tv_animation';

  // 动漫分类单独接番剧榜单；B 站全部失败时自动降级回豆瓣原逻辑
  if (isAnime) {
    const animePage = await resolveAnimePage(pageStart, pageLimit);
    if (animePage) {
      const cacheTime = await safeCacheTime();
      const response: DoubanResult = {
        code: 200,
        message: '获取成功',
        list: animePage.list,
        hasMore: animePage.hasMore,
        source: animePage.source,
      };
      return NextResponse.json(response, {
        headers: {
          'X-Anime-Source': animePage.source,
          'X-Anime-Has-More': String(animePage.hasMore),
          'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
          'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        },
      });
    }

    // 深分页（start > 0）且 B 站全部失败：必须返回空列表，绝不能降级到豆瓣。
    // 豆瓣动漫池只有 22 条且 id / 封面 / 标题风格都不同，混进已加载的 B 站列表
    // 后面会出现「前 100 条 B 站番剧 + 突然 22 条豆瓣动漫」的错乱观感。
    if (pageStart > 0) {
      const response: DoubanResult = {
        code: 200,
        message: '获取成功',
        list: [],
        hasMore: false,
        source: 'exhausted',
      };
      return NextResponse.json(response, {
        headers: {
          'X-Anime-Source': 'exhausted',
          'X-Anime-Has-More': 'false',
          // 空结果不能被长缓存固化，否则上游恢复后仍翻不动
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
          'CDN-Cache-Control': 'no-store',
          'Vercel-CDN-Cache-Control': 'no-store',
        },
      });
    }

    console.warn(
      `[anime] 所有 B 站源均失败，降级回豆瓣（该分类豆瓣池仅 22 条）。` +
        `若部署在 Cloudflare Pages / Workers，出口 IP 会被 api.bilibili.com 整段封锁(-412)，` +
        `需配置 ANIME_RANK_PROXY 指向可访问 B 站的中转`
    );
  }

  const target = `https://m.douban.com/rexxar/api/v2/subject/recent_hot/${kind}?start=${pageStart}&limit=${pageLimit}&category=${category}&type=${type}`;

  try {
    // 调用豆瓣 API
    const doubanData = await fetchDoubanData(target);

    // 转换数据格式
    const list: DoubanItem[] = doubanData.items.map((item) => ({
      id: item.id,
      title: item.title,
      poster: item.pic?.normal || item.pic?.large || '',
      rate: item.rating?.value ? item.rating.value.toFixed(1) : '',
      year: item.card_subtitle?.match(/(\d{4})/)?.[1] || '',
    }));

    // 用 total 精确判断是否还有下一页；total 缺失时回退到按页大小估计
    const total = Number(doubanData.total);
    const hasMore = Number.isFinite(total)
      ? pageStart + list.length < total
      : list.length >= pageLimit;

    const response: DoubanResult = {
      code: 200,
      message: '获取成功',
      list: list,
      hasMore,
      source: 'douban',
    };

    // 动漫降级时只做短缓存：一次上游抖动不该让 22 条结果在 CDN 上固化 2 小时
    const degraded = isAnime && getAnimeSource() !== 'douban';
    const cacheTime = degraded
      ? DEGRADED_CACHE_SECONDS
      : await safeCacheTime();
    return NextResponse.json(response, {
      headers: {
        ...(isAnime ? { 'X-Anime-Source': 'douban-fallback' } : {}),
        'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
        'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: '获取豆瓣数据失败', details: (error as Error).message },
      { status: 500 }
    );
  }
}
