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

// ---- 动漫榜单：B 站番剧索引 ----
// 豆瓣 recent_hot/tv 的动漫池仅约 18 部，改用 B 站番剧索引（total 4000+，支持分页）。
// 可选环境变量（不改代码即可微调）：
//   ANIME_RANK_SOURCE = bilibili(默认) | douban   douban 表示回退到原有豆瓣逻辑
//   ANIME_RANK_ORDER  = 0(热度) | 2(评分,默认) | 3(最新)
//   ANIME_SEASON_TYPE = 1(番剧,默认) | 2(国创)
const BILI_INDEX_API = 'https://api.bilibili.com/pgc/season/index/result';
// 与 douban/page.tsx 的 pageLimit: 25 保持一致，改这里必须同步改前端翻页步长
const ANIME_PAGE_SIZE = 25;

interface BiliAnimeItem {
  title: string;
  cover: string;
  score?: string;
  season_id: number;
  index_show?: string;
}

function getAnimeSource(): string {
  return process.env.ANIME_RANK_SOURCE || 'bilibili';
}

// 资源站按片名搜索，B 站标题里的「（中配）」等后缀会导致搜不到，做保守清洗
function cleanAnimeTitle(title: string): string {
  return title
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/(中文配音|日语配音|普通话版|中配|日配|粤配)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 返回 null 表示上游失败，由调用方降级回豆瓣原逻辑 */
async function fetchBiliAnime(start: number): Promise<DoubanItem[] | null> {
  const order = process.env.ANIME_RANK_ORDER || '2';
  const seasonType = process.env.ANIME_SEASON_TYPE || '1';
  const page = Math.floor(start / ANIME_PAGE_SIZE) + 1;
  const target = `${BILI_INDEX_API}?st=${seasonType}&order=${order}&sort=0&page=${page}&season_type=${seasonType}&pagesize=${ANIME_PAGE_SIZE}&type=1`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(target, {
      signal: controller.signal,
      headers: {
        Referer: 'https://www.bilibili.com/',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
    });
    if (!response.ok) return null;

    const json = await response.json();
    const list = json?.data?.list;
    if (json?.code !== 0 || !Array.isArray(list)) return null;

    return (list as BiliAnimeItem[]).map((item) => ({
      // bili: 前缀供 VideoCard 生成 B 站外链，避免误跳到豆瓣
      id: `bili:${item.season_id}`,
      title: cleanAnimeTitle(item.title || ''),
      // 原图约 1MB，用 B 站 CDN 缩略参数压到约 37KB；保留 http，由图片代理服务端取
      poster: item.cover ? `${item.cover}@480w_640h_1c.webp` : '',
      rate: (item.score || '').match(/^\d+(\.\d+)?$/)?.[0] || '',
      year: (item.index_show || '').match(/(\d{4})/)?.[1] || '',
    }));
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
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

  // 动漫分类单独接番剧榜单；上游失败时自动降级回豆瓣原逻辑
  if (kind === 'tv' && type === 'tv_animation' && getAnimeSource() !== 'douban') {
    const animeList = await fetchBiliAnime(pageStart);
    if (animeList !== null) {
      const cacheTime = await getCacheTime();
      return NextResponse.json(
        { code: 200, message: '获取成功', list: animeList } as DoubanResult,
        {
          headers: {
            'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
            'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
            'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          },
        }
      );
    }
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

    const response: DoubanResult = {
      code: 200,
      message: '获取成功',
      list: list,
    };

    const cacheTime = await getCacheTime();
    return NextResponse.json(response, {
      headers: {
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
