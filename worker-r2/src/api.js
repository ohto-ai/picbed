/**
 * 接口实现 —— 上传 / 列表 / 隐藏 / 改分级 / 删除，以及公开的相册列表。
 *
 * 约定：
 *   * 管理接口一律返回 Cache-Control: no-store，且**不带 CORS 头**（同源的管理页才用得上，
 *     不给跨站读取的机会）。只有公开的相册接口带 Access-Control-Allow-Origin: *。
 *   * 上传用「裸 body + X-Filename 头」，不用 multipart —— request.formData() 会把整个文件
 *     读进内存（Worker 上限 128MB），裸 body 可以直接流式转写进 R2。
 */

import { RATINGS, allowedRatings, isListable } from './access.js';
import { readSsoIdentity, ssoSessionEnabled } from './sso-session.js';
import * as db from './db.js';

// ---------- 响应小工具 ----------

const CORS_PUBLIC = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  // 公开接口不需要密码，但客户端可能**顺手带上** x-picbed-key（比如同一套请求封装
  // 统一加头）。不在预检里放行它的话，浏览器会在发请求前就把整个请求拦掉，
  // 报「Request header field x-picbed-key is not allowed by Access-Control-Allow-Headers」。
  // 放行一个用不上的头没有安全影响，但能避免这类整页加载失败。
  'Access-Control-Allow-Headers': 'Content-Type, X-Picbed-Key',
  'Access-Control-Max-Age': '86400',
};

/**
 * 公开列表缓存的整体失效开关（键固定、值是版本时间戳）。
 * 缓存键带版本号（见 publicListInner）：bump 一次，老条目不动（TTL 到点自然消失），
 * 新请求全部换新键回源。在此之前「失效」要枚举 档位×相册×页码 的全部组合，枚举不完。
 */
const LIST_VERSION_KEY = new Request('https://picbed-cache.internal/list-version', { method: 'GET' });

/** 任何会改变公开列表的写操作成功后调用（路由层统一挂，见 index.js）。失败静默：大不了缓存多活一个 TTL */
export async function bumpPublicListVersion() {
  try {
    await caches.default.put(
      LIST_VERSION_KEY,
      new Response(String(Date.now()), { headers: { 'Cache-Control': 'max-age=86400' } })
    );
  } catch (e) {
    console.error('[picbed] bumpPublicListVersion 失败（不影响响应）:', e);
  }
}

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extra },
  });
}

export function jsonErr(status, message, extra = {}) {
  return json({ error: message }, status, extra);
}

/** 管理接口的响应（不带 CORS，不缓存） */
function jsonAdmin(data, status = 200) {
  return json(data, status, { 'Cache-Control': 'no-store' });
}

/**
 * 删除若干条记录对应的 R2 对象（原图 + 缩略图）。
 * R2 的 delete 一次最多 1000 个键，所以按 1000 分块。
 *
 * 刻意吞掉失败：调用方都遵循「先删数据库行、后删对象」的顺序（与
 * scripts/backfill-dedup.mjs 的说明同一套理由）—— 行已经没了，这里再抛错只会让用户
 * 对着「删除失败」重试出一个 404；残留的孤儿对象交给 R2 侧的存储清理兜底，
 * 比「有记录没对象」的坏图轻得多。
 */
async function deleteObjects(env, rows) {
  const keys = [];
  for (const r of rows) {
    if (r.r2_key) keys.push(r.r2_key);
    if (r.thumb_key) keys.push(r.thumb_key); // 缩略图和原图一起清，别留孤儿
  }
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    await env.BUCKET.delete(batch).catch((e) => {
      console.error('[picbed] R2 对象删除失败（残留孤儿对象，可手动清理）:', batch, e);
    });
  }
}

/**
 * 常数时间字符串比较：长度不同、内容不同都走满同一趟循环，
 * 不给「逐字符猜密码」的时序侧信道留信号。
 * 密码参与比较的两处（鉴权、公开接口的 refresh 门槛）都必须走它 ——
 * 后者在匿名可达的路径上，尤其不能泄漏「比到了第几位」。
 */
function timingSafeEqual(a, b) {
  const ab = new TextEncoder().encode(String(a));
  const bb = new TextEncoder().encode(String(b));
  let diff = ab.length ^ bb.length;
  for (let i = 0, len = Math.max(ab.length, bb.length); i < len; i++) {
    diff |= (ab[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

/**
 * 管理接口鉴权。
 * 未配置 PICBED_PASSWORD 时**一律拒绝**（fail closed）——不能让「忘了设密码」变成「谁都能传」。
 * @returns {Response|null} 返回 Response 表示鉴权失败，null 表示通过
 */
export async function requireAuth(request, env) {
  // ohtoai SSO 会话优先：/admin 用 HttpOnly Cookie，img 站点用 x-picbed-sso 头。
  if (await readSsoIdentity(request, env)) return null;

  const hasPassword = Boolean(env.PICBED_PASSWORD);
  const hasSso = ssoSessionEnabled(env);
  if (!hasPassword && !hasSso) {
    return jsonErr(
      503,
      '服务端尚未配置 PICBED_PASSWORD 或 ohtoai SSO，管理接口已停用（fail closed）',
    );
  }
  if (hasPassword && timingSafeEqual(request.headers.get('x-picbed-key') || '', env.PICBED_PASSWORD)) {
    return null;
  }
  return jsonErr(403, hasSso && !hasPassword ? 'ohtoai SSO 会话无效' : '密码错误');
}

// ---------- 键与路径 ----------

const EXT_BY_TYPE = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
};

function randHex(bytes) {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 读一个可能含非 ASCII 的请求头。
 * HTTP 头只能放 Latin-1，所以前端传中文文件名/相册名时会先 URL 编码，这里解回来。
 */
function headerText(request, name) {
  const raw = request.headers.get(name);
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw; // 没编码或编码坏了就用原样，不至于整个请求失败
  }
}

/**
 * 净化相册名。返回 null 表示含保留段（调用方应回 400）。
 *
 * ⚠️ 必须接受 UTF-8：现有相册名是中文（`旅行` 之类）。早期版本只保留 `[a-zA-Z0-9._-]`，
 * 结果会把中文相册名整段抹掉、静默变成根目录 —— 这类错误在界面上很难看出来。
 * 只挡真正危险的字符：路径分隔符、控制字符、以及文件系统保留字符。
 *
 * 相册名与 R2 键是解耦的：这里改的只是数据库里的一列，不影响任何图片的直链。
 */
export function safeAlbum(raw) {
  const segs = String(raw || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..');

  // 保留段必须在「净化之前」判断：净化会削掉开头的下划线，
  // _picbed 会被悄悄变成 picbed，检查就永远命不中了。
  // 只剥开头的非字母数字（_ . - 空格），中文本身就是字母，不会被误剥。
  if (segs.some((s) => s.replace(/^[^\p{L}\p{N}]+/u, '').toLowerCase() === 'picbed')) return null;

  return segs
    .map((s) =>
      s
        .replace(/[\\:*?"<>|\u0000-\u001f]/g, '_') // 危险字符
        .replace(/^[._]+|[._]+$/g, '') // 首尾的点和下划线（隐藏文件风格）
        .slice(0, 60)
    )
    .filter(Boolean)
    .join('/');
}

/**
 * 默认相册名：按 UTC 日期的 `YYYY/MM/DD`。
 * 与迁移脚本从旧键推导出来的相册名（`2026/10/03`）保持一致，
 * 这样新传的图和搬过来的老图在同一个相册体系里。
 */
export function dateAlbum() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`;
}

/**
 * 生成 R2 键：<PREFIX>/<日期>/<时分秒>_<8位随机>.<ext>
 *
 * 键是**不透明且不可变**的：相册名不参与其中（相册是数据库里的一列，随便改都不影响直链）。
 * 与旧站保持同样的前缀和日期目录形状，迁移过来的键不用改。
 *
 * 带 sha256 时改走内容寻址：<PREFIX>/<sha256>.<ext> —— 同内容永远同键，
 * 就算查重漏网（比如老库还没回填），同键 put 也是覆盖同一对象，存储层天然幂等。
 * 64 位十六进制比原来的 8 位随机更不可猜，直链反而更安全。
 */
function makeKey(env, filename, contentType, sha256) {
  const prefix = String(env.PREFIX || 'img').replace(/^\/+|\/+$/g, '') || 'img';

  const name = String(filename || '');
  let ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (!/^[a-z0-9]{2,8}$/.test(ext)) ext = '';
  ext = ext || EXT_BY_TYPE[contentType] || 'bin';

  if (sha256) return `${prefix}/${sha256}.${ext}`;

  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dateDir = dateAlbum();
  const time = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;

  // 键里刻意不放原始文件名（与旧站一致）：省掉一整套 URL 编码/转义问题，
  // 也不会把用户的文件名暴露在 URL 上。原始名完整存在 D1 的 filename 列里，管理页照常显示。
  //
  // 随机部分用 4 字节（8 位十六进制）：直链是公开的，键别太好猜。
  return `${prefix}/${dateDir}/${time}_${randHex(4)}.${ext}`;
}

/**
 * 客户端声明的内容指纹（可选参数）：64 位小写十六进制。
 * 传了才参与查重与键生成；格式不对就当没传（静默降级成老逻辑，不让上传失败）。
 *
 * ⚠️ 已知取舍：服务端不复核「声明值与内容一致」。免费版 10ms CPU 算不动大文件的
 *    SHA-256，声明错了会让查重/内容寻址键指到错误内容上；本接口只有持有管理密码的
 *    人能调，属于自伤面，故不做在线校验。要收紧时从这里加：对小体积（≤5MB）回读
 *    R2 对象复核，或改由专门的长任务算。
 */
function normSha256(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(s) ? s : '';
}

/** 缩略图扩展名跟着 Content-Type 走：浏览器的 toBlob 在不支持 WebP 时会静默退回 PNG */
const THUMB_EXT_BY_TYPE = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' };
const THUMB_MIME = new Set(Object.keys(THUMB_EXT_BY_TYPE)); // 缩略图接受的类型（与扩展名表同源）

/**
 * 缩略图的键：放在原图旁边，主干加 `.thumb.<ext>`。
 *   img/2026/10/03/164503_e72bf439.png → img/2026/10/03/164503_e72bf439.thumb.webp
 *
 * 放旁边是为了删除时一并清理，也让「有原图必有缩略图」在存储上看得见。
 * 注意扩展名由**原图键**和 Content-Type 决定，与 album 无关 ——
 * album 是可变的（还会是中文），键必须保持不可变。
 */
function thumbKeyOf(key, contentType) {
  const ext = THUMB_EXT_BY_TYPE[contentType] || 'webp';
  return key.replace(/\.[^./]+$/, '') + '.thumb.' + ext;
}

// ---------- 上传 ----------

class TooLargeError extends Error {}
class EmptyBodyError extends Error {}

/** 图片对象的 HTTP 元数据（直链的内容类型与缓存时长），单传与分片两套路径共用 */
function imageHttpMetadata(env, contentType) {
  const httpMetadata = { contentType: contentType || 'application/octet-stream' };
  // SVG 直接打开会执行脚本，而生产直链走 R2 自定义域名、根本不经过 Worker
  // （index.js serveFromR2 里那套 CSP sandbox 线上拿不到）。
  // Content-Disposition: attachment 让浏览器「下载而不是打开」—— <img> 内嵌不受影响
  // （嵌入加载会忽略这个头），被当成文档执行的那条路被切断。
  // 缩略图不接受 SVG（见 handleThumbUpload），所以缩略图键不受此影响。
  if (contentType === 'image/svg+xml') httpMetadata.contentDisposition = 'attachment';
  const cacheSeconds = Number(env.IMAGE_CACHE_SECONDS) || 0;
  if (cacheSeconds > 0) httpMetadata.cacheControl = `public, max-age=${cacheSeconds}`;
  return httpMetadata;
}

/**
 * 直传/分片的 Content-Type 门禁：只放行 image/*（没带类型则落到 application/octet-stream）。
 * 直链由 R2 自定义域名按这里存的类型原样直出，凡是浏览器会当文档执行的类型
 * （text/html、application/xhtml+xml…）一律不能入库 —— 这是「站点源上不出现活动内容」的防线。
 * @returns {Response|null} 返回 Response 表示类型非法（调用方直接返回），null 表示通过
 */
function assertImageMime(contentType) {
  if (contentType && !contentType.startsWith('image/')) {
    return jsonErr(415, '只接受图片类型（image/*）');
  }
  return null;
}

/** 上传分级：非法值静默回落到 unspecified（与旧行为一致） */
function normRating(raw, env) {
  const rating = String(raw || env.UPLOAD_DEFAULT_RATING || 'unspecified').trim();
  return RATINGS.includes(rating) ? rating : 'unspecified';
}

/**
 * 上传相册。raw 为 undefined / null 表示「没指定」→ 按日期归档；
 * 空串是有效意图「传到根目录」。
 * @returns {string|null} null 表示含保留段（调用方应回 400）
 */
function normAlbum(raw, env) {
  return raw === undefined || raw === null ? dateAlbum() : safeAlbum(raw);
}

/** 文件名只取最后一段，避免有人塞路径进来 */
function normFilename(raw) {
  return String(raw == null ? '' : raw).split(/[\\/]/).pop().slice(0, 200) || 'image';
}

function normContentType(raw) {
  return String(raw || '').split(';')[0].trim().toLowerCase();
}

/** 分片接口用的键校验：必须是本站前缀下的键，且不能有 . / .. 路径段 */
function validStorageKey(env, key) {
  const prefix = String(env.PREFIX || 'img').replace(/^\/+|\/+$/g, '') || 'img';
  if (!key || !key.startsWith(prefix + '/')) return false;
  return !key.split('/').some((s) => s === '.' || s === '..');
}

/**
 * R2 的分片错误里，只有「会话不存在 / 已过期 / 已完成」该让客户端整传重来（410）；
 * 其它（R2 短暂故障、网络等）回 502，客户端会按普通可重试错误退避重试，不会白扔已传分片。
 */
function isMissingUploadError(e) {
  // 只认「整个 multipart 会话不存在」（10024 / NoSuchUpload）。
  // 10025（某个分片找不到）说明会话还在、只是 ETag 对不上，应该按普通错误重试/报错，
  // 而不是让客户端整传重来 —— 那会制造第二个会话，分片反而更容易混。
  const msg = String((e && e.message) || e || '');
  if (/10025/i.test(msg)) return false;
  return /does not exist|NoSuchUpload|10024/i.test(msg);
}

/**
 * 把请求体写进 R2，并保证不超过 limit。返回实际写入的字节数。
 *
 * ⚠️ 不要写成 `env.BUCKET.put(key, request.body.pipeThrough(new TransformStream(...)))`：
 * R2 要求传入的流**长度已知**，而 TransformStream 的可读端长度未知，线上会直接报
 * 「Provided readable stream must have a known length (request/response body or readable
 * half of FixedLengthStream)」。本地模拟桶不检查这条，所以只有部署到线上才会暴露。
 *
 * 这里按「长度是否已知」分两条路：
 *   - 有 Content-Length（浏览器 XHR / curl 上传都属此类）→ 直接把 request.body 交给 R2，
 *     全程流式、不占内存；写完后用 R2 返回的 size 复核一次，超限就删掉。
 *   - 没有 Content-Length（chunked 等）→ 只能整体读进来再按真实长度判断。
 */
async function putObjectLimited(env, key, request, contentType, limit) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > limit) throw new TooLargeError('declared too large');

  const httpMetadata = imageHttpMetadata(env, contentType);

  if (declared > 0) {
    const obj = await env.BUCKET.put(key, request.body, { httpMetadata });
    // ⚠️ 必须判空：put() 的返回类型是 R2Object | null（预条件不满足时给 null）。
    // 不判的话会拿 declared 当成功继续往下走，调用方接着往 D1 写元数据 ——
    // 结果就是「数据库里有记录、对象存储里没对象」这种不一致（线上出过一次）。
    if (!obj) throw new Error('R2 put 返回 null，对象未写入');
    const size = obj.size != null ? obj.size : declared;
    // 兜底：声明与实际不符时（或流被截断），以 R2 记录的为准
    if (size > limit) {
      await env.BUCKET.delete(key).catch(() => {});
      throw new TooLargeError('actual too large');
    }
    if (!size) throw new EmptyBodyError('empty');
    return size;
  }

  const buf = await request.arrayBuffer();
  if (buf.byteLength > limit) throw new TooLargeError('actual too large');
  if (!buf.byteLength) throw new EmptyBodyError('empty');
  const obj2 = await env.BUCKET.put(key, buf, { httpMetadata });
  if (!obj2) throw new Error('R2 put 返回 null，对象未写入');
  return buf.byteLength;
}

/** 把数据库行整理成给前端用的形状（补上完整直链与缩略图直链） */
export function shape(row, env) {
  const base = String(env.IMAGE_BASE || '').replace(/\/+$/, '');
  const abs = (k) => (base ? `${base}/${k}` : k);
  return {
    id: row.id,
    key: row.r2_key,
    url: abs(row.r2_key),
    // 缩略图是**独立的 R2 对象**，不是原图加查询参数 ——
    // R2 会忽略未知查询参数、拿原图回 200，那样「缩略图 404 就退回原图」的判断永远不触发。
    thumb_url: row.thumb_key ? abs(row.thumb_key) : null,
    filename: row.filename,
    mime: row.mime,
    size: row.size,
    is_hidden: Number(row.is_hidden) || 0,
    rating: row.rating,
    album: row.album,
    uploaded_at: row.uploaded_at,
    updated_at: row.updated_at || null,
  };
}

/**
 * 落库，并处理「并发上传同一内容」的竞态：sha256 上有唯一索引，谁后插谁撞。
 * 撞了就把既有行当结果返回；本次传的对象只在键不同时才删 ——
 * 键相同说明和既有行指向同一个对象（同哈希同键），删了会把人家也删没。
 */
async function insertDedup(env, row) {
  try {
    const id = await db.insertImage(env, row);
    return { image: shape({ id, ...row }, env), existed: false };
  } catch (e) {
    const msg = String((e && e.message) || e || '');
    if (!row.sha256 || !msg.includes('UNIQUE constraint failed: images.sha256')) throw e;
    const existing = await db.getImageBySha(env, row.sha256).catch(() => null);
    if (!existing) throw e; // 撞的不是 sha256（理论上不会），按原错误走
    if (existing.r2_key !== row.r2_key) await env.BUCKET.delete(row.r2_key).catch(() => {});
    return { image: shape(existing, env), existed: true };
  }
}

/**
 * POST /api/upload
 * 裸 body 上传；文件名放 X-Filename（非 ASCII 要 URL 编码），
 * 可选 query 参数 `?rating=` 与 `?album=`，可选头 `x-sha256`（内容指纹，传了就查重）。
 */
export async function handleUpload(request, env) {
  const limit = Number(env.MAX_UPLOAD_BYTES) || 50 * 1024 * 1024;
  const limitMb = Math.round(limit / 1024 / 1024);

  const declared = Number(request.headers.get('content-length') || 0);
  if (declared && declared > limit) return jsonErr(413, `文件超过 ${limitMb}MB 上限`);
  if (!request.body) return jsonErr(400, '空请求体');

  // 文件名：只取最后一段，避免有人塞路径进来
  const filename = normFilename(headerText(request, 'x-filename'));

  const contentType = normContentType(request.headers.get('content-type'));
  const badMime = assertImageMime(contentType);
  if (badMime) return badMime;
  const sha256 = normSha256(request.headers.get('x-sha256'));

  // 查重在**读 body 之前**：同内容已经在库里，就一个字节都不用传。
  // 命中时请求体没被消费也没关系 —— 返回响应后连接照常收尾。
  if (sha256) {
    const existing = await db.getImageBySha(env, sha256).catch(() => null);
    if (existing) return jsonAdmin({ image: shape(existing, env), exists: true });
  }

  // 分级和相册走 query 参数（`?rating=&album=`）。为什么不用请求头：
  //   1. HTTP 头只能放 Latin-1，中文相册名得先 URL 编码再由服务端解回来，绕；
  //   2. 头里区分不出「没传」和「传了空值」，而 album= 空串正是「传到根目录」这个有效意图。
  const q = new URL(request.url).searchParams;

  const rating = normRating(q.get('rating'), env);

  // 相册只写数据库列，不进键：键保持不透明不可变，之后随便改相册都不会动直链。
  // 完全不指定时才按日期归档（YYYY/MM/DD），与迁移过来的老图保持同一套相册命名。
  const album = normAlbum(q.has('album') ? q.get('album') : undefined, env);
  if (album === null) return jsonErr(400, '_picbed 是保留目录名，不能用作相册');

  const key = makeKey(env, filename, contentType, sha256);

  let size;
  try {
    size = await putObjectLimited(env, key, request, contentType, limit);
  } catch (e) {
    if (e instanceof TooLargeError) return jsonErr(413, `文件超过 ${limitMb}MB 上限`);
    if (e instanceof EmptyBodyError) return jsonErr(400, '空文件');
    return jsonErr(502, '写入 R2 失败：' + (e && e.message ? e.message : e));
  }

  const row = {
    r2_key: key,
    filename,
    mime: contentType || null,
    size,
    is_hidden: 0,
    rating,
    album,
    uploaded_at: db.nowIso(),
    sha256: sha256 || null,
  };

  try {
    const { image, existed } = await insertDedup(env, row);
    if (existed) {
      // 并发同内容竞态：对象可能刚被我们覆盖过（同键同字节，无损），库里用既有行
      return jsonAdmin({ image, exists: true });
    }
    return jsonAdmin({ image }, 201);
  } catch (e) {
    // 元数据没写成就把对象删掉，不留孤儿；但既有行若正引用这个键（同哈希同键的
    // 并发上传），删了会把人家也删没 —— 那就留着，顶多剩个无记录的对象。
    const ref = await db.getImageByKey(env, key).catch(() => null);
    if (!ref) await env.BUCKET.delete(key).catch(() => {});
    return jsonErr(500, '元数据写入失败：' + (e && e.message ? e.message : e));
  }
}

// ---------- 分片上传（大文件） ----------
//
// 协议：begin 拿 {key, uploadId} → 若干个 PUT part（每个分片一个独立请求）→ complete → 写 D1。
// 服务端**不保存会话状态**：uploadId 与已传分片由客户端保存（官方指南就是这么设计的），
// 未完成的会话由 R2 自己兜底（7 天未完成自动中止），这里不需要清理任务。
//
// 分片约束（R2 侧）：除最后一片外每片 ≥ 5MiB；单文件最多 10000 片。
// 前端用 10MiB 一片，单文件仍在 MAX_UPLOAD_BYTES（95MB）以内，远低于 100MB 请求体硬上限。

/** POST /api/upload/begin —— 建立分片会话，返回 {key, uploadId} */
export async function handleUploadBegin(request, env) {
  const { body, error } = await readJson(request);
  if (error) return jsonErr(400, error);

  const limit = Number(env.MAX_UPLOAD_BYTES) || 50 * 1024 * 1024;
  const size = Number(body && body.size);
  if (!Number.isFinite(size) || size <= 0) return jsonErr(400, '缺少有效的文件大小');
  if (size > limit) return jsonErr(413, `文件超过 ${Math.round(limit / 1024 / 1024)}MB 上限`);

  const filename = normFilename(body.filename);
  const contentType = normContentType(body.contentType);
  const badMime = assertImageMime(contentType);
  if (badMime) return badMime;
  const sha256 = normSha256(body.sha256);
  // 相册/分级真正落库在 complete；这里先把能提前发现的问题（保留名）挡掉，
  // 免得用户白传 90MB 之后才拿到 400。
  const album = normAlbum(body.album, env);
  if (album === null) return jsonErr(400, '_picbed 是保留目录名，不能用作相册');

  // 查重放在建会话之前：同内容已经在库里，就别开分片会话了，一个字节都不用传。
  if (sha256) {
    const existing = await db.getImageBySha(env, sha256).catch(() => null);
    if (existing) return jsonAdmin({ image: shape(existing, env), exists: true });
  }

  const key = makeKey(env, filename, contentType, sha256);
  try {
    const upload = await env.BUCKET.createMultipartUpload(key, {
      httpMetadata: imageHttpMetadata(env, contentType),
      // 把声明的大小烧进 R2 对象元数据：complete 时用它核对合并后的真实大小，
      // 防止「只传了一部分分片就 complete」这种错误悄悄生成一张残缺的图。
      customMetadata: { declaredSize: String(size) },
    });
    return jsonAdmin({ key, uploadId: upload.uploadId }, 201);
  } catch (e) {
    return jsonErr(502, '创建分片上传失败：' + (e && e.message ? e.message : e));
  }
}

/**
 * PUT /api/upload/part?key=&uploadId=&partNumber= —— 上传一个分片（裸 body）。
 *
 * 有 Content-Length 时直接把 request.body 交给 R2（流式、不占内存）：
 * 官方示例就是传 request.body，前提是长度已知（浏览器 XHR 一定会带）。
 * 没有长度时只能整片读进内存 —— 一片只有 10MiB，可接受。
 */
export async function handleUploadPart(request, url, env) {
  const key = url.searchParams.get('key') || '';
  const uploadId = url.searchParams.get('uploadId') || '';
  const partNumber = Number(url.searchParams.get('partNumber'));

  if (!validStorageKey(env, key)) return jsonErr(400, '非法键');
  if (!uploadId) return jsonErr(400, '缺少 uploadId');
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return jsonErr(400, 'partNumber 必须是 1-10000 的整数');
  }
  if (!request.body) return jsonErr(400, '空请求体');

  // 单片不可能比整个文件上限还大；先按声明值挡一道，避免把超大请求体转给 R2
  const limit = Number(env.MAX_UPLOAD_BYTES) || 50 * 1024 * 1024;
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > limit) return jsonErr(413, '分片过大');

  let payload;
  if (declared > 0) {
    payload = request.body;
  } else {
    payload = await request.arrayBuffer();
    if (!payload.byteLength) return jsonErr(400, '空分片');
    if (payload.byteLength > limit) return jsonErr(413, '分片过大');
  }

  try {
    const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
    const part = await upload.uploadPart(partNumber, payload);
    return jsonAdmin({
      partNumber: part.partNumber,
      etag: part.etag,
      size: declared > 0 ? declared : payload.byteLength,
    });
  } catch (e) {
    // 410 = 会话已失效（uploadId 过期 / 已被 abort）：前端据此丢弃分片状态、重新 begin 整传。
    // 其它错误回 502，让客户端按可重试错误处理（退避后重传这一片，而不是整传重来）。
    return jsonErr(
      isMissingUploadError(e) ? 410 : 502,
      '分片上传失败：' + (e && e.message ? e.message : e)
    );
  }
}

/** POST /api/upload/complete —— 合并分片、写 D1。body: {key, uploadId, filename, contentType, album?, rating?, parts:[{partNumber, etag}]} */
export async function handleUploadComplete(request, env) {
  const { body, error } = await readJson(request);
  if (error) return jsonErr(400, error);

  const key = String((body && body.key) || '');
  const uploadId = String((body && body.uploadId) || '');
  if (!validStorageKey(env, key)) return jsonErr(400, '非法键');
  if (!uploadId) return jsonErr(400, '缺少 uploadId');

  const rawParts = Array.isArray(body.parts) ? body.parts : [];
  if (!rawParts.length) return jsonErr(400, 'parts 不能为空');
  if (rawParts.length > 10000) return jsonErr(400, '分片数量超出上限');

  const parts = [];
  for (const p of rawParts) {
    const n = Number(p && (p.partNumber != null ? p.partNumber : p.n));
    const etag = p && p.etag;
    if (!Number.isInteger(n) || n < 1 || n > 10000) {
      return jsonErr(400, 'partNumber 必须是 1-10000 的整数');
    }
    if (typeof etag !== 'string' || !etag) return jsonErr(400, '缺少分片 etag');
    parts.push({ partNumber: n, etag });
  }
  parts.sort((a, b) => a.partNumber - b.partNumber);
  for (let i = 1; i < parts.length; i++) {
    if (parts[i].partNumber === parts[i - 1].partNumber) return jsonErr(400, '分片编号重复');
  }

  const limit = Number(env.MAX_UPLOAD_BYTES) || 50 * 1024 * 1024;
  const filename = normFilename(body.filename);
  const contentType = normContentType(body.contentType);
  const badMime = assertImageMime(contentType);
  if (badMime) return badMime;
  const sha256 = normSha256(body.sha256);
  const rating = normRating(body.rating, env);
  const album = normAlbum(body.album, env);
  if (album === null) return jsonErr(400, '_picbed 是保留目录名，不能用作相册');

  let obj;
  try {
    const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
    obj = await upload.complete(parts);
  } catch (e) {
    // 上一次 complete 可能其实成功了、只是响应没回到客户端（断网/关页）。
    // 键是不可变的，D1 里已经有这个键就直接把它当成功返回，避免客户端重传出一张重复图。
    const existing = await db.getImageByKey(env, key).catch(() => null);
    if (existing) return jsonAdmin({ image: shape(existing, env), exists: true });
    return jsonErr(
      isMissingUploadError(e) ? 410 : 502,
      '合并分片失败：' + (e && e.message ? e.message : e)
    );
  }

  // 兜底复核真实大小：begin 时把声明值写进了 R2 的 customMetadata，
  // 合并后对不上就说明分片不完整（或客户端声明有误），删对象回 400。
  const size = obj && obj.size;
  if (!size) {
    await env.BUCKET.delete(key).catch(() => {});
    return jsonErr(400, '空文件');
  }
  const expected = Number(
    (obj.customMetadata && obj.customMetadata.declaredSize) || (body && body.size) || 0
  );
  if (expected > 0 && size !== expected) {
    await env.BUCKET.delete(key).catch(() => {});
    return jsonErr(400, `分片不完整：合并后 ${size} 字节，与声明的 ${expected} 字节不一致`);
  }
  if (size > limit) {
    await env.BUCKET.delete(key).catch(() => {});
    return jsonErr(413, `文件超过 ${Math.round(limit / 1024 / 1024)}MB 上限`);
  }

  // begin 到 complete 之间可能有并发上传抢先落了库（同内容）：直接采用既有行，
  // 不再插第二条。自己这份对象只在键不同时才删 —— 键相同说明指向同一个对象
  // （同哈希同键，可能正是我们刚合并出来的），删了会把既有行也删没。
  if (sha256) {
    const existing = await db.getImageBySha(env, sha256).catch(() => null);
    if (existing) {
      if (existing.r2_key !== key) await env.BUCKET.delete(key).catch(() => {});
      return jsonAdmin({ image: shape(existing, env), exists: true });
    }
  }

  const row = {
    r2_key: key,
    filename,
    mime: contentType || null,
    size,
    is_hidden: 0,
    rating,
    album,
    uploaded_at: db.nowIso(),
    sha256: sha256 || null,
  };

  try {
    const { image, existed } = await insertDedup(env, row);
    if (existed) return jsonAdmin({ image, exists: true });
    return jsonAdmin({ image }, 201);
  } catch (e) {
    // 元数据没写成就把对象删掉，不留孤儿；但既有行若正引用这个键（同哈希同键的
    // 并发上传），删了会把人家也删没 —— 那就留着，顶多剩个无记录的对象。
    const ref = await db.getImageByKey(env, key).catch(() => null);
    if (!ref) await env.BUCKET.delete(key).catch(() => {});
    return jsonErr(500, '元数据写入失败：' + (e && e.message ? e.message : e));
  }
}

/** POST /api/upload/abort —— 放弃一个分片会话，清掉 R2 侧已传分片。body: {key, uploadId} */
export async function handleUploadAbort(request, env) {
  const { body, error } = await readJson(request);
  if (error) return jsonErr(400, error);

  const key = String((body && body.key) || '');
  const uploadId = String((body && body.uploadId) || '');
  if (!validStorageKey(env, key)) return jsonErr(400, '非法键');
  if (!uploadId) return jsonErr(400, '缺少 uploadId');

  try {
    await env.BUCKET.resumeMultipartUpload(key, uploadId).abort();
    return jsonAdmin({ ok: true });
  } catch (e) {
    // 会话本来就不存在（已过期 / 已完成）时 abort 会报错；对调用方来说结果一样，都是「没了」。
    // 前端对这条请求是 fire-and-forget，状态码只用于排障。
    return jsonErr(
      isMissingUploadError(e) ? 410 : 502,
      '放弃会话失败：' + (e && e.message ? e.message : e)
    );
  }
}

// ---------- 管理：列表 / 修改 / 删除 ----------

function intParam(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(n, min), max);
}

/** GET /api/images —— 管理列表，看得见全部（含隐藏与 unspecified） */
export async function handleAdminList(url, env) {
  const page = intParam(url.searchParams.get('page'), 1, 1, 100000);
  const pageSize = intParam(url.searchParams.get('pageSize'), 50, 1, 200);
  const rating = url.searchParams.get('rating') || '';
  const hiddenRaw = url.searchParams.get('hidden');
  const hidden = hiddenRaw === '0' ? 0 : hiddenRaw === '1' ? 1 : undefined;
  const q = (url.searchParams.get('q') || '').trim();
  const album = url.searchParams.get('album') || '';

  if (rating && !RATINGS.includes(rating)) return jsonErr(400, `rating 只能是 ${RATINGS.join(' / ')}`);

  const thumb = url.searchParams.get('thumb') || ''; // 'missing' = 只列还没有缩略图的（批量补全用）
  // 带 album= 参数（哪怕是空串）就按它精确筛选：空串 = 只列根目录下的图。
  // 完全不传 album 才是「不筛相册」——否则根目录视图会把整库图片都列出来。
  const albumFilter = url.searchParams.has('album') ? url.searchParams.get('album') || '' : undefined;

  const { total, rows } = await db.listImages(env, {
    page, pageSize, rating, hidden, q, album: albumFilter, thumbMissing: thumb === 'missing',
  });

  // 子相册只在第一页返回：前端只在 reset（切目录）时渲染文件夹，翻页时不追加。
  // 一次查询就够，别按页重复算。
  const folders = page === 1 ? childFolders(await db.listAlbumCounts(env, album), album) : [];

  return jsonAdmin({ total, page, pageSize, album, folders, images: rows.map((r) => shape(r, env)) });
}

/** GET /api/albums —— 相册名列表（管理页的筛选候选，单独一个接口避免每次列表都 GROUP BY 扫全表） */
export async function handleAlbums(env) {
  const rows = await db.listAlbums(env);
  return jsonAdmin({ albums: rows });
}

/** 读一次请求体并解析成 JSON（请求体只能读一次，所以统一在这里读） */
async function readJson(request) {
  try {
    return { body: await request.json() };
  } catch {
    return { error: '请求体不是合法 JSON' };
  }
}

/** 从**已解析**的请求体里取白名单字段；不认识的一律忽略 */
function readPatch(body) {
  if (!body || typeof body !== 'object') return { error: '请求体必须是 JSON 对象' };

  const patch = {};
  if ('is_hidden' in body) {
    const v = body.is_hidden;
    if (v === true || v === 1 || v === '1') patch.is_hidden = 1;
    else if (v === false || v === 0 || v === '0') patch.is_hidden = 0;
    else return { error: 'is_hidden 只能是 0 或 1' };
  }
  if ('rating' in body) {
    if (!RATINGS.includes(body.rating)) return { error: `rating 只能是 ${RATINGS.join(' / ')}` };
    patch.rating = body.rating;
  }
  if ('album' in body) {
    // 移动图片/相册就是改这一列；传空串表示移到根目录
    const a = safeAlbum(body.album);
    if (a === null) return { error: '_picbed 是保留目录名，不能用作相册' };
    patch.album = a;
  }
  if ('filename' in body) {
    // 只改展示用的文件名。r2_key 不可变，所以直链不受影响。
    const f = String(body.filename == null ? '' : body.filename)
      .replace(/[\u0000-\u001f]/g, '')
      .trim()
      .slice(0, 200);
    if (!f) return { error: '文件名不能为空' };
    patch.filename = f;
  }
  return { patch };
}

/** 把一系列 album 值折叠成「当前层级的直接子相册」（含子树图片数） */
function childFolders(rows, album) {
  const prefix = album ? album + '/' : '';
  const map = new Map();
  for (const r of rows) {
    const a = r.album || '';
    if (!a) continue;
    const rest = prefix ? (a === album ? '' : a.startsWith(prefix) ? a.slice(prefix.length) : '') : a;
    if (!rest) continue; // 正好是当前相册本身，不是子相册
    const child = prefix + rest.split('/')[0];
    map.set(child, (map.get(child) || 0) + (r.n || 0));
  }
  return [...map]
    .map(([name, n]) => ({ album: name, n }))
    .sort((a, b) => a.album.localeCompare(b.album, 'zh'));
}

/** PATCH /api/images/:id —— 改 is_hidden / rating / album / filename，可只传其中几个 */
export async function handleUpdate(request, env, id) {
  const { body, error: jsonError } = await readJson(request);
  if (jsonError) return jsonErr(400, jsonError);

  const { patch, error } = readPatch(body);
  if (error) return jsonErr(400, error);
  if (!Object.keys(patch).length) return jsonErr(400, '没有要修改的字段（接受 is_hidden / rating / album / filename）');

  const changed = await db.updateImages(env, [id], patch);
  if (!changed) return jsonErr(404, '没有这条记录');

  const row = await db.getImageById(env, id);
  if (!row) return jsonAdmin({ deleted: true }); // 更新与重读之间被并发删除：别拿 null 去崩 shape
  return jsonAdmin({ image: shape(row, env) });
}

/** POST /api/images/bulk —— 批量：{ ids, is_hidden?, rating?, album?, filename? } 或 { ids, delete: true } */
export async function handleBulk(request, env) {
  const { body, error: jsonError } = await readJson(request);
  if (jsonError) return jsonErr(400, jsonError);

  const ids = Array.isArray(body && body.ids) ? body.ids.map(Number).filter(Number.isInteger) : [];
  if (!ids.length) return jsonErr(400, 'ids 不能为空');
  if (ids.length > 500) return jsonErr(400, '一次最多处理 500 条');

  if (body.delete === true) {
    const rows = await db.getImagesByIds(env, ids);
    if (rows.length) {
      // 先删行、后删对象：中途断掉残留的只是孤儿对象（重跑可清），
      // 反过来会出现「有记录没对象」的坏图 —— 与 scripts/backfill-dedup.mjs 的顺序说明同理。
      await db.deleteImages(env, rows.map((r) => r.id));
      await deleteObjects(env, rows);
    }
    return jsonAdmin({ deleted: rows.length });
  }

  const { patch, error } = readPatch(body);
  if (error) return jsonErr(400, error);
  if (!Object.keys(patch).length) return jsonErr(400, '没有要修改的字段（接受 is_hidden / rating / album / filename）');

  const changed = await db.updateImages(env, ids, patch);
  return jsonAdmin({ updated: changed });
}

/** DELETE /api/images/:id —— 同时删数据库记录与 R2 对象（原图 + 缩略图） */
export async function handleDelete(env, id) {
  const row = await db.getImageById(env, id);
  if (!row) return jsonErr(404, '没有这条记录');
  // 先删行、后删对象（顺序理由见 handleBulk 的删除分支）
  await db.deleteImages(env, [row.id]);
  await deleteObjects(env, [row]);
  return jsonAdmin({ deleted: 1, key: row.r2_key });
}

/**
 * PUT /api/images/:id/thumb —— 上传浏览器生成的缩略图。
 * 缩略图键由服务端从原图键推导（同目录 `<主干>.thumb.webp`），前端不用关心命名。
 * 这条接口失败不影响原图：thumb_key 保持 NULL，前端会退回加载原图。
 */
export async function handleThumbUpload(request, env, id) {
  const row = await db.getImageById(env, id);
  if (!row) return jsonErr(404, '没有这条记录');

  const contentType = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || 'image/webp';
  // 只收浏览器 canvas 实际产出的三种（与 THUMB_EXT_BY_TYPE 同源）：SVG 当缩略图没有意义，
  // 反而会把「直链是可执行文档」的风险带进 thumb_key。服务端用不上的类型直接拒收。
  if (!THUMB_MIME.has(contentType)) return jsonErr(400, '缩略图只支持 webp / jpg / png');
  const limit = Number(env.THUMB_MAX_BYTES) || 2 * 1024 * 1024;
  if (!request.body) return jsonErr(400, '空请求体');

  const key = thumbKeyOf(row.r2_key, contentType);
  try {
    await putObjectLimited(env, key, request, contentType, limit);
  } catch (e) {
    if (e instanceof TooLargeError) return jsonErr(413, `缩略图超过 ${Math.round(limit / 1024 / 1024)}MB 上限`);
    if (e instanceof EmptyBodyError) return jsonErr(400, '空缩略图');
    return jsonErr(502, '写入缩略图失败：' + (e && e.message ? e.message : e));
  }

  await db.setThumbKey(env, id, key);
  const fresh = await db.getImageById(env, id);
  if (!fresh) return jsonAdmin({ deleted: true }); // 同 handleUpdate：并发删除的窗口里别崩 shape
  return jsonAdmin({ image: shape(fresh, env) });
}

// ---------- 相册（整体操作，都是改一列，不动 R2 对象） ----------

/** POST /api/albums/rename { from, to } —— 重命名/移动整个相册（含子相册） */
export async function handleAlbumRename(request, env) {
  const { body, error } = await readJson(request);
  if (error) return jsonErr(400, error);

  // to 必须是显式字符串：漏传和「移到根目录（空串）」是两回事，
  // safeAlbum(undefined) 会返回 ''，不拦的话漏传 = 整棵子树静默搬到根目录
  const rawTo = body ? body.to : undefined;
  if (typeof rawTo !== 'string') return jsonErr(400, '缺少目标相册名');
  const from = safeAlbum(body && body.from);
  const to = safeAlbum(rawTo);
  if (from === null || to === null) return jsonErr(400, '_picbed 是保留目录名，不能用作相册');
  if (!from) return jsonErr(400, '不能重命名根目录');
  // 不能把相册移进它自己或它的子相册，否则子树会自我嵌套
  if (to === from || to.startsWith(from + '/')) return jsonErr(400, '不能移动到自身或其子相册下');

  const changed = await db.renameAlbum(env, from, to);
  return jsonAdmin({ changed, from, to });
}

/** GET /api/albums/stats?album=<名> —— 删之前的统计，供确认框显示「将删除 N 张图」 */
export async function handleAlbumStats(url, env) {
  const album = url.searchParams.get('album') || '';
  if (!album) return jsonErr(400, '缺少相册名');

  const rows = await db.albumRows(env, album);
  const folders = childFolders(await db.listAlbumCounts(env, album), album).length;
  return jsonAdmin({
    album,
    images: rows.length,
    folders,
    bytes: rows.reduce((s, r) => s + (r.size || 0), 0),
  });
}

/** DELETE /api/albums?album=<名> —— 删除整个相册子树（数据库记录 + R2 对象） */
export async function handleAlbumDelete(url, env) {
  const album = safeAlbum(url.searchParams.get('album'));
  if (album === null) return jsonErr(400, '非法的相册名');
  if (!album) return jsonErr(400, '不能删除根目录');

  const rows = await db.albumRows(env, album);
  // 先删行、后删对象（顺序理由见 handleBulk 的删除分支）
  const changed = await db.deleteAlbumRows(env, album);
  await deleteObjects(env, rows);
  return jsonAdmin({ deleted: changed, album });
}

// ---------- 远程转存 ----------

const TYPE_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
};

function nameFromUrl(u) {
  try {
    return decodeURIComponent(new URL(u).pathname.split('/').pop() || '');
  } catch {
    return '';
  }
}

/**
 * POST /api/transfer { url } —— 抓取远程图片转存到 R2。
 * 逻辑沿用旧 Worker 的 /url（抓取 → 校验类型与大小 → 写 R2 → 写 D1）。
 */
export async function handleTransfer(request, env) {
  const { body, error } = await readJson(request);
  if (error) return jsonErr(400, error);

  const src = body && body.url;
  if (!src || !/^https?:\/\//i.test(src)) return jsonErr(400, '请提供合法的 http(s) 图片地址');

  // 转存上限独立于 MAX_UPLOAD_BYTES：这条路径整包读内存（下面的 arrayBuffer），
  // 受 128MB isolate 内存约束，不能跟着上传上限一起放大（见 wrangler.toml）。
  const limit = Number(env.TRANSFER_MAX_BYTES) || 50 * 1024 * 1024;
  let resp;
  try {
    resp = await fetch(src, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; PicBed/1.0)' },
    });
  } catch (e) {
    return jsonErr(502, '抓取失败：' + (e && e.name === 'TimeoutError' ? '请求超时' : e && e.message));
  }
  if (!resp.ok) return jsonErr(502, `抓取失败：目标返回 HTTP ${resp.status}`);

  const declared = Number(resp.headers.get('content-length') || 0);
  if (declared > limit) return jsonErr(413, '远程图片超过大小上限');

  let contentType = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const filename = nameFromUrl(src) || 'image';
  if (!contentType.startsWith('image/')) {
    contentType = TYPE_BY_EXT[(filename.split('.').pop() || '').toLowerCase()] || '';
    if (!contentType) return jsonErr(400, '目标不是图片（无法识别 Content-Type）');
  }

  // 声明值只是参考：没有 Content-Length（或对端撒谎）时响应可能无限长 —— 整包
  // arrayBuffer 会把 isolate 的 128MB 内存吃穿。逐块累计、超限立刻掐断，
  // 内存占用封顶在 limit + 一个 chunk。
  let buf;
  if (resp.body && resp.body.getReader) {
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > limit) {
        reader.cancel().catch(() => {});
        return jsonErr(413, '远程图片超过大小上限');
      }
      chunks.push(value);
    }
    buf = new Uint8Array(received);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
  } else {
    buf = new Uint8Array(await resp.arrayBuffer());
  }
  if (!buf.byteLength) return jsonErr(400, '空文件');

  // 分级/相册的校验放在**写 R2 之前**：保留名 400 时对象还没传，不留孤儿。
  // 相册语义与 /api/upload 对齐：不传 = 按日期归档；空串 = 根目录（此前空串会错误回落到日期相册）。
  let rating = String(body.rating || env.UPLOAD_DEFAULT_RATING || 'unspecified').trim();
  if (!RATINGS.includes(rating)) rating = 'unspecified';
  const album = body.album === undefined || body.album === null ? dateAlbum() : safeAlbum(body.album);
  if (album === null) return jsonErr(400, '_picbed 是保留目录名，不能用作相册');

  const key = makeKey(env, filename, contentType);
  // 与单传/分片共用同一套元数据（含 SVG 的 attachment，见 imageHttpMetadata 的说明）
  await env.BUCKET.put(key, buf, { httpMetadata: imageHttpMetadata(env, contentType) });

  const row = {
    r2_key: key,
    filename,
    mime: contentType,
    size: buf.byteLength,
    is_hidden: 0,
    rating,
    album,
    uploaded_at: db.nowIso(),
  };
  try {
    const id = await db.insertImage(env, row);
    return jsonAdmin({ image: shape({ id, ...row }, env) }, 201);
  } catch (e) {
    await env.BUCKET.delete(key).catch(() => {});
    return jsonErr(500, '元数据写入失败：' + (e && e.message ? e.message : e));
  }
}

// ---------- 公开：相册列表 ----------

/**
 * GET /api/public/images?album=&rating=&page=&pageSize=
 *
 * 只返回「可陈列」的图（见 access.js）。默认只列 G，靠 ?rating= 参数放宽：
 *   ?rating=r15 → G + R12 + R15     ?rating=r15_only → 仅 R15
 *
 * 缓存由 LIST_CACHE_SECONDS 控制，默认 0 = 不缓存（永远最新）。
 * 大于 0 时用 Cache API 显式存（Worker 生成的响应不会被 Cloudflare 自动缓存，必须显式存），
 * 代价是最长这么久才更新——按需在 wrangler.toml 里调。
 */
export async function handlePublicList(request, url, env, ctx) {
  try {
    return await publicListInner(request, url, env, ctx);
  } catch (e) {
    // 公开路径匿名可达：D1 故障的异常会冒泡到顶层 catch，把错误原文（SQL 片段、绑定参数）
    // 直接回给任意访客 —— 这里拦下，只回通用文案，细节留在 console。
    // 错误响应也必须带 CORS 头，否则浏览器把它当网络错误，访客看不到任何提示。
    console.error('[picbed] 公开列表失败:', e);
    return new Response(JSON.stringify({ error: '相册列表暂时不可用，请稍后再试' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_PUBLIC },
    });
  }
}

async function publicListInner(request, url, env, ctx) {
  const cacheSeconds = Number(env.LIST_CACHE_SECONDS) || 0;
  // refresh=1 是强制回源的开关，原来任何人可传 —— 等于给匿名留了个「绕过缓存直打 D1」的口子。
  // 现在只有带管理密码的请求才生效（公开页从不发密码，访客侧永远走缓存）。
  // 比较必须走常数时间版：这条路径匿名可达，不能泄漏密码的比较进度。
  const bypass = url.searchParams.get('refresh') === '1'
    && !!env.PICBED_PASSWORD
    && timingSafeEqual(request.headers.get('x-picbed-key') || '', env.PICBED_PASSWORD);
  const useCache = cacheSeconds > 0 && !bypass && request.method === 'GET';

  // 缓存键带「列表版本」：版本存在 Cache API 的固定键里（Date.now()），任何增删改成功
  // 都 bump 它 —— 老条目不删（TTL 到点自然消失），但新请求全部用新键，必然回源拿到新数据。
  // 之前的困境是「失效要枚举所有 档位×相册×页码 组合，枚举不完」，版本化让失效变成一次定点写。
  // 代价：公开请求多一次 Cache API 读（同机房内存级，不占 D1/KV 额度）。
  let listVersion = '0';
  if (useCache) {
    const vHit = await caches.default.match(LIST_VERSION_KEY);
    if (vHit) listVersion = (await vHit.text()) || '0';
  }

  let cacheKey = null;
  if (useCache) {
    const keyed = url.toString() + (url.toString().includes('?') ? '&' : '?') + 'lv=' + listVersion;
    cacheKey = new Request(keyed, { method: 'GET' });
    const hit = await caches.default.match(cacheKey);
    if (hit) return hit;
  }

  const { allowed, label } = allowedRatings(url.searchParams.get('rating'), env);
  // 公开侧页码上限压低：LIMIT/OFFSET 深翻页按扫描行数计费（D1），匿名可刷；
  // 200 页 × 100 张/页已远超单个相册的实际浏览深度。管理列表有密码，不受此限。
  const page = intParam(url.searchParams.get('page'), 1, 1, 200);
  const pageSize = intParam(url.searchParams.get('pageSize'), 60, 1, 100);
  // 与 /api/images 同一套语义：带 album=（哪怕空串）就精确筛该相册，不传才是不筛
  const albumFilter = url.searchParams.has('album') ? url.searchParams.get('album') || '' : undefined;
  const album = albumFilter || '';

  const { total, rows } = await db.listPublicImages(env, { page, pageSize, album: albumFilter, allowed });
  // 子相册同样只在第一页给；用可陈列过滤，避免让访客看出隐藏相册的存在
  const folders = page === 1 ? childFolders(await db.listPublicAlbumCounts(env, album, allowed), album) : [];

  // 双保险：SQL 已经按同一套规则筛过，这里再按 isListable 复核一遍。
  // 两处规则同源（都来自 access.js），但只要将来有人改了一处，这道复核能保证
  // 「列表里出现的图」一定满足 isListable —— 相册不会漏出不该陈列的图。
  const images = rows.filter((r) => isListable(r, allowed)).map((r) => shape(r, env));

  const body = JSON.stringify({ total, page, pageSize, rating: label, album, folders, images });

  if (useCache) {
    const res = new Response(body, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}`,
        ...CORS_PUBLIC,
      },
    });
    ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
    return res;
  }

  return new Response(body, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_PUBLIC,
    },
  });
}

export { CORS_PUBLIC };
