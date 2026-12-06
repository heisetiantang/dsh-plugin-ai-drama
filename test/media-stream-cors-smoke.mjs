/**
 * fork-2 / v0.16.320：media-stream 的 CORS 头。
 *
 * 背景：desktop 应用页面 origin 是 `dsh-app://app`，媒体流走宿主的 `http://127.0.0.1:<port>`，
 * 属跨源请求。缺 `Access-Control-Allow-Origin` 时页面里的 fetch 会被浏览器拦掉
 *（崩溃日志 console 段满屏 `blocked by CORS policy`）。这里只验证「每个出口都带 CORS 头」，
 * 不验 ticket 校验（那部分需要真实项目目录）。
 */
import assert from 'node:assert/strict'

import { MEDIA_STREAM_CORS_HEADERS, createMediaStreamHandler } from '../lib/media.js'

const handler = createMediaStreamHandler()

function mockResponse() {
  const captured = { status: 0, headers: null, body: null }
  return {
    captured,
    res: {
      writeHead(status, headers) { captured.status = status; captured.headers = headers || {} },
      end(body) { captured.body = body },
      destroy() {},
    },
  }
}

// 1. CORS 头常量本身：允许任意源，并暴露 range/etag 这些跨源读得到的头
assert.equal(MEDIA_STREAM_CORS_HEADERS['access-control-allow-origin'], '*')
assert.match(MEDIA_STREAM_CORS_HEADERS['access-control-expose-headers'], /content-range/)

// 2. OPTIONS 预检：204 + 允许方法与头
{
  const { captured, res } = mockResponse()
  await handler({ method: 'OPTIONS', url: '/api/ai-drama/media-stream', headers: {} }, res)
  assert.equal(captured.status, 204, '预检应回 204')
  assert.equal(captured.headers['access-control-allow-origin'], '*')
  assert.match(captured.headers['access-control-allow-methods'], /GET/)
}

// 3. 非 GET/HEAD/OPTIONS：405，但也要带 CORS 头（否则浏览器连错误都读不到）
{
  const { captured, res } = mockResponse()
  await handler({ method: 'POST', url: '/api/ai-drama/media-stream', headers: {} }, res)
  assert.equal(captured.status, 405)
  assert.equal(captured.headers['access-control-allow-origin'], '*')
}

// 4. 无效 ticket：401，并带 CORS 头
{
  const { captured, res } = mockResponse()
  await handler({ method: 'GET', url: '/api/ai-drama/media-stream?ticket=bad', headers: {} }, res)
  assert.equal(captured.status, 401)
  assert.equal(captured.headers['access-control-allow-origin'], '*')
  assert.equal(captured.headers['cache-control'], 'no-store')
}

console.log('media-stream cors: 4 passed, 0 failed')
