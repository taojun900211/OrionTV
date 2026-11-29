import Logger from '@/utils/Logger';

const logger = Logger.withTag('M3U8');

interface CacheEntry {
  resolution: string | null;
  timestamp: number;
}

const resolutionCache: { [url: string]: CacheEntry } = {};
const CACHE_DURATION = 30 * 60 * 1000; // 30 minutes

/**
 * 采集站的 m3u8 里 RESOLUTION 标签经常是错的（比如标 1080x608，实际是 1920x1080），
 * 所以这里不再信任标签，改为直接把首段 ts 拉下来解析 H.264 SPS，拿到真实帧宽高。
 * 解析不出来时才退回标签的值。
 */

class BitReader {
  private bytes: Uint8Array;
  private pos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  u(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byteIndex = this.pos >> 3;
      if (byteIndex >= this.bytes.length) {
        throw new Error('eof');
      }
      const bitIndex = 7 - (this.pos & 7);
      v = (v << 1) | ((this.bytes[byteIndex] >> bitIndex) & 1);
      this.pos++;
    }
    return v;
  }

  ue(): number {
    let zeros = 0;
    while (this.u(1) === 0) {
      zeros++;
      if (zeros > 31) {
        throw new Error('bad ue');
      }
    }
    if (zeros === 0) {
      return 0;
    }
    return ((1 << zeros) - 1) + this.u(zeros);
  }

  se(): number {
    const v = this.ue();
    return v & 1 ? (v + 1) / 2 : -(v / 2);
  }
}

const HIGH_PROFILES = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134];

function stripEmulation(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i];
    if (zeros >= 2 && v === 3) {
      zeros = 0;
      continue;
    }
    out.push(v);
    zeros = v === 0 ? zeros + 1 : 0;
  }
  return new Uint8Array(out);
}

function parseSpsPayload(payload: Uint8Array): { width: number; height: number } | null {
  try {
    const raw = payload.slice(0, Math.min(payload.length, 512));
    const br = new BitReader(stripEmulation(raw));
    const profileIdc = br.u(8);
    br.u(8); // constraint flags
    br.u(8); // level_idc
    br.ue(); // seq_parameter_set_id

    let chromaFormat = 1; // default 4:2:0
    if (HIGH_PROFILES.indexOf(profileIdc) >= 0) {
      chromaFormat = br.ue();
      if (chromaFormat === 3) {
        br.u(1); // separate_colour_plane_flag
      }
      br.ue(); // bit_depth_luma_minus8
      br.ue(); // bit_depth_chroma_minus8
      br.u(1); // qpprime_y_zero_transform_bypass_flag
      if (br.u(1)) {
        // seq_scaling_matrix_present_flag
        const count = chromaFormat === 3 ? 12 : 8;
        for (let i = 0; i < count; i++) {
          if (br.u(1)) {
            const size = i < 6 ? 16 : 64;
            let last = 8;
            for (let j = 0; j < size; j++) {
              const delta = br.se();
              if (delta !== 0) {
                last = (last + delta + 256) % 256;
              }
            }
          }
        }
      }
    }

    br.ue(); // log2_max_frame_num_minus4
    const pocType = br.ue();
    if (pocType === 0) {
      br.ue();
    } else if (pocType === 1) {
      br.u(1);
      br.se();
      br.se();
      const n = br.ue();
      for (let i = 0; i < n; i++) {
        br.se();
      }
    }
    br.ue(); // max_num_ref_frames
    br.u(1); // gaps_in_frame_num_value_allowed_flag

    const widthMbs = br.ue() + 1;
    const heightMapUnits = br.ue() + 1;
    const frameMbsOnly = br.u(1);
    if (!frameMbsOnly) {
      br.u(1); // mb_adaptive_frame_field_flag
    }
    br.u(1); // direct_8x8_inference_flag

    let width = widthMbs * 16;
    let height = (2 - frameMbsOnly) * heightMapUnits * 16;

    if (br.u(1)) {
      // frame_cropping_flag
      const cropLeft = br.ue();
      const cropRight = br.ue();
      const cropTop = br.ue();
      const cropBottom = br.ue();
      const cropUnitX = chromaFormat === 0 || chromaFormat === 3 ? 1 : 2;
      const cropUnitY = (chromaFormat === 0 || chromaFormat === 3 ? 1 : 2) * (2 - frameMbsOnly);
      width -= (cropLeft + cropRight) * cropUnitX;
      height -= (cropTop + cropBottom) * cropUnitY;
    }

    if (width <= 0 || height <= 0 || width > 8192 || height > 8192) {
      return null;
    }
    return { width, height };
  } catch {
    return null;
  }
}

function extractRealSize(bytes: Uint8Array): { width: number; height: number } | null {
  // 按 PID 收集 TS 负载，再从负载里找 SPS(NAL type 7)
  const payloads: { [pid: number]: number[] } = {};
  for (let i = 0; i + 188 <= bytes.length; i += 188) {
    if (bytes[i] !== 0x47) {
      continue;
    }
    const pid = ((bytes[i + 1] & 0x1f) << 8) | bytes[i + 2];
    if (pid === 0x1fff) {
      continue;
    }
    const afc = (bytes[i + 3] >> 4) & 0x3;
    let offset = 4;
    if (afc & 0x2) {
      offset = 5 + bytes[i + 4];
    }
    if ((afc & 0x1) === 0) {
      continue;
    }
    if (!payloads[pid]) {
      payloads[pid] = [];
    }
    const buf = payloads[pid];
    for (let j = i + offset; j < i + 188; j++) {
      buf.push(bytes[j]);
    }
  }

  for (const pidKey of Object.keys(payloads)) {
    const arr = new Uint8Array(payloads[Number(pidKey)]);
    for (let i = 0; i + 4 < arr.length; i++) {
      if (arr[i] !== 0 || arr[i + 1] !== 0 || arr[i + 2] !== 1) {
        continue;
      }
      const nalType = arr[i + 3] & 0x1f;
      if (nalType !== 7) {
        continue;
      }
      let end = arr.length;
      for (let j = i + 4; j + 3 < arr.length; j++) {
        if (arr[j] === 0 && arr[j + 1] === 0 && arr[j + 2] === 1) {
          end = j;
          break;
        }
      }
      const parsed = parseSpsPayload(arr.slice(i + 4, end));
      if (parsed) {
        return parsed;
      }
    }
  }
  return null;
}

function joinUrl(base: string, relative: string): string {
  const rel = relative.trim();
  if (/^https?:\/\//i.test(rel)) {
    return rel;
  }
  if (rel.startsWith('//')) {
    const scheme = base.match(/^https?:/i);
    return (scheme ? scheme[0] : 'https:') + rel;
  }
  const originMatch = base.match(/^https?:\/\/[^/]+/i);
  const origin = originMatch ? originMatch[0] : '';
  if (rel.startsWith('/')) {
    return origin + rel;
  }
  const noQuery = base.replace(/[?#].*$/, '');
  const dir = noQuery.replace(/\/[^/]*$/, '/');
  return dir + rel;
}

async function fetchText(url: string, timeoutMs = 6000): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      return null;
    }
    return await response.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function fetchBinary(url: string, maxBytes: number, timeoutMs = 8000): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.responseType = 'arraybuffer';
      xhr.timeout = timeoutMs;
      try {
        xhr.setRequestHeader('Range', `bytes=0-${maxBytes}`);
      } catch {
        // 某些实现不允许设置 Range，忽略即可
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 400 && xhr.response) {
          resolve(new Uint8Array(xhr.response));
        } else {
          resolve(null);
        }
      };
      xhr.onerror = () => resolve(null);
      xhr.ontimeout = () => resolve(null);
      xhr.send();
    } catch {
      resolve(null);
    }
  });
}

const formatSize = (size: { width: number; height: number }) => `${size.width}×${size.height}`;

export const getResolutionFromM3U8 = async (
  url: string,
  signal?: AbortSignal
): Promise<string | null> => {
  const perfStart = performance.now();

  const cachedEntry = resolutionCache[url];
  if (cachedEntry && Date.now() - cachedEntry.timestamp < CACHE_DURATION) {
    return cachedEntry.resolution;
  }

  if (signal?.aborted) {
    return null;
  }

  const store = (resolution: string | null) => {
    resolutionCache[url] = { resolution, timestamp: Date.now() };
    return resolution;
  };

  try {
    const playlist = await fetchText(url);
    if (!playlist || !playlist.includes('#EXTM3U')) {
      logger.info(`[M3U8] not a playlist: ${url.substring(0, 80)}`);
      return store(null);
    }

    const lines = playlist.split('\n').map((line) => line.trim());

    // 1) 多码率：挑带宽最高的那条，同时记下标签标称值
    let declared: string | null = null;
    let mediaUrl = url;
    let mediaPlaylist = playlist;
    let bestBandwidth = -1;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) {
        continue;
      }
      const next = lines[i + 1];
      if (!next || next.startsWith('#')) {
        continue;
      }
      const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/);
      const resMatch = lines[i].match(/RESOLUTION=(\d+)x(\d+)/);
      const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
      if (bw > bestBandwidth) {
        bestBandwidth = bw;
        const variantUrl = joinUrl(url, next);
        const variantPlaylist = await fetchText(variantUrl);
        if (variantPlaylist && variantPlaylist.includes('#EXTM3U')) {
          mediaUrl = variantUrl;
          mediaPlaylist = variantPlaylist;
          declared = resMatch ? `${parseInt(resMatch[1], 10)}×${parseInt(resMatch[2], 10)}` : null;
        }
      }
    }

    // 2) 取首个分片，解析真实帧尺寸（AES-128 加密的片源解不了密，直接用标签值）
    const encrypted = mediaPlaylist.includes('#EXT-X-KEY');
    const segment = encrypted
      ? null
      : mediaPlaylist
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line.length > 0 && !line.startsWith('#'));

    if (segment) {
      const segmentUrl = joinUrl(mediaUrl, segment);
      const bytes = await fetchBinary(segmentUrl, 400000);
      if (bytes && bytes.length > 188 && bytes[0] === 0x47) {
        const size = extractRealSize(bytes);
        if (size) {
          const text = formatSize(size);
          const perfEnd = performance.now();
          logger.info(`[M3U8] real size ${text} (${(perfEnd - perfStart).toFixed(0)}ms) ${url.substring(0, 60)}`);
          return store(text);
        }
      }
    }

    if (declared) {
      logger.info(`[M3U8] fallback to declared tag ${declared}`);
      return store(declared);
    }

    return store(null);
  } catch (error) {
    logger.info(`[M3U8] resolution detection error: ${error}`);
    return store(null);
  }
};
