import { Readable } from 'stream';

// 配置部分
const CONFIG = {
  // 默认目标URL - 所有请求都代理到这里
  defaultTarget: 'https://n8n-cucbyphg.ap-northeast-1.clawcloudrun.com',

  // CORS 配置
  cors: {
    enabled: true,
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'],
    headers: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'X-API-Key'],
    credentials: true,
    maxAge: 86400,
  },
};

export default async function handler(req, res) {
  // 处理 CORS 预检请求
  if (req.method === 'OPTIONS') {
    return handleCORS(req, res);
  }

  // 设置 CORS 头部
  if (CONFIG.cors.enabled) {
    setCORSHeaders(res, req);
  }

  // 构建代理URL - 直接拼接默认目标 + 当前路径和查询参数
  const url = new URL(req.url, `http://${req.headers.host}`);
  const proxyUrl = `${CONFIG.defaultTarget}${url.pathname}${url.search}`;

  try {
    // 准备请求头
    const forwardHeaders = prepareHeaders(req, proxyUrl);

    // 构建请求选项
    const fetchOptions = {
      method: req.method,
      headers: forwardHeaders,
      redirect: 'manual',
    };

    // 处理请求体
    if (hasRequestBody(req.method)) {
      fetchOptions.body = await getRequestBody(req);
    }

    console.log(`[PROXY] ${req.method} ${proxyUrl}`);

    // 发送代理请求
    const response = await fetch(proxyUrl, fetchOptions);

    // 处理重定向
    if (isRedirect(response.status)) {
      return handleRedirect(response, res, proxyUrl);
    }

    // 设置响应状态和头部
    res.status(response.status);
    setResponseHeaders(response, res);

    // 流式传输响应
    await streamResponse(response, res);
  } catch (error) {
    console.error('[PROXY ERROR]:', error);

    if (!res.headersSent) {
      res.status(500).json({
        error: 'Proxy request failed',
        message: error.message,
        code: error.code || 'UNKNOWN_ERROR',
      });
    }
  }
}

// 处理CORS预检请求
function handleCORS(req, res) {
  setCORSHeaders(res, req);
  res.status(204).end();
}

// 设置CORS头部
function setCORSHeaders(res, req) {
  const { cors } = CONFIG;

  const origin = req.headers.origin;
  if (cors.origin === '*' || !origin) {
    res.setHeader('Access-Control-Allow-Origin', cors.origin);
  } else if (Array.isArray(cors.origin)) {
    if (cors.origin.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
  } else if (cors.origin === origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }

  res.setHeader('Access-Control-Allow-Methods', cors.methods.join(', '));
  res.setHeader('Access-Control-Allow-Headers', cors.headers.join(', '));
  res.setHeader('Access-Control-Max-Age', cors.maxAge.toString());

  if (cors.credentials) {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, X-Content-Range, Content-Disposition');
}

// 准备转发的请求头
function prepareHeaders(req, proxyUrl) {
  const forwardHeaders = {};
  const excludeHeaders = ['host', 'connection', 'content-length', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host'];

  Object.keys(req.headers).forEach((key) => {
    if (!excludeHeaders.includes(key.toLowerCase())) {
      forwardHeaders[key] = req.headers[key];
    }
  });

  // 设置正确的 Host 头部
  const targetHost = new URL(proxyUrl).host;
  forwardHeaders['host'] = targetHost;

  // 添加代理相关头部
  forwardHeaders['x-forwarded-for'] = req.headers['x-forwarded-for'] || req.connection?.remoteAddress || 'unknown';
  forwardHeaders['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'https';
  forwardHeaders['x-forwarded-host'] = req.headers.host;
  forwardHeaders['x-real-ip'] = req.headers['x-real-ip'] || req.connection?.remoteAddress;

  // 设置 User-Agent（如果没有的话）
  if (!forwardHeaders['user-agent']) {
    forwardHeaders['user-agent'] = 'Mozilla/5.0 (compatible; Proxy-Service/1.0)';
  }

  return forwardHeaders;
}

// 检查是否有请求体
function hasRequestBody(method) {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase());
}

// 获取请求体
async function getRequestBody(req) {
  if (!hasRequestBody(req.method)) {
    return undefined;
  }

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// 检查是否为重定向状态码
function isRedirect(status) {
  return status >= 300 && status < 400;
}

// 处理重定向 - 简化版本
function handleRedirect(response, res, originalUrl) {
  const location = response.headers.get('location');
  if (!location) {
    res.status(response.status).end();
    return;
  }

  // 简单的重定向处理
  let redirectUrl;
  if (location.startsWith('/')) {
    // 相对路径，直接使用
    redirectUrl = location;
  } else if (location.startsWith('http')) {
    // 绝对URL，直接使用
    redirectUrl = location;
  } else {
    // 其他情况，基于原URL计算
    redirectUrl = new URL(location, originalUrl).href;
  }

  console.log(`[REDIRECT] ${response.status} ${location} -> ${redirectUrl}`);
  res.redirect(response.status, redirectUrl);
}

// 设置响应头
function setResponseHeaders(response, res) {
  const excludeHeaders = ['content-encoding', 'transfer-encoding', 'connection', 'access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers', 'access-control-max-age', 'access-control-allow-credentials'];

  response.headers.forEach((value, key) => {
    if (!excludeHeaders.includes(key.toLowerCase())) {
      res.setHeader(key, value);
    }
  });
}

// 流式传输响应
async function streamResponse(response, res) {
  if (!response.body) {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  const stream = new Readable({
    read() {},
  });

  // 错误处理
  stream.on('error', (error) => {
    console.error('[STREAM ERROR]:', error);
    if (!res.headersSent) {
      res.status(500).end();
    }
  });

  // 开始流式传输
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          stream.push(null);
          break;
        }
        stream.push(Buffer.from(value));
      }
    } catch (error) {
      stream.destroy(error);
    }
  })();

  stream.pipe(res);
}
