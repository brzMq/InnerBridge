#!/usr/bin/env node
/**
 * Zero-dependency stdio <-> Streamable HTTP bridge for InnerBridge MCP Server.
 * IMPORTANT: NEVER write logs to stdout; stdout carries newline-delimited JSON-RPC frames only.
 */
const http = require('http');
const https = require('https');
const readline = require('readline');

const mcpUrl = process.env.INNERBRIDGE_MCP_URL || 'http://127.0.0.1:7893/mcp';
const mcpToken = process.env.INNERBRIDGE_MCP_TOKEN || '';

let parsedUrl;
try {
  parsedUrl = new URL(mcpUrl);
} catch (err) {
  process.stderr.write(`[innerbridge-mcp-stdio] Invalid INNERBRIDGE_MCP_URL: ${err.message}\n`);
  process.exit(1);
}

const transport = parsedUrl.protocol === 'https:' ? https : http;

function writeFrame(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function writeError(id, code, message) {
  if (id === undefined) return;
  writeFrame({
    jsonrpc: '2.0',
    id: id === null ? null : id,
    error: { code, message },
  });
}

function forwardMessage(rawPayload) {
  return new Promise((resolve) => {
    const body = Buffer.from(rawPayload, 'utf8');
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': body.length,
      Accept: 'application/json',
    };
    if (mcpToken) {
      headers.Authorization = `Bearer ${mcpToken}`;
    }
    const req = transport.request({
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'POST',
      headers,
      timeout: 120000,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve({ statusCode: res.statusCode || 0, text });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', (err) => {
      resolve({ statusCode: 0, error: err });
    });
    req.write(body);
    req.end();
  });
}

let inFlight = 0;
let stdinClosed = false;

function maybeExit() {
  if (stdinClosed && inFlight === 0) {
    process.exit(0);
  }
}

async function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    writeError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  const hasId = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined;
  const replyId = hasId ? parsed.id : (Array.isArray(parsed) ? null : undefined);

  inFlight += 1;
  try {
    const res = await forwardMessage(trimmed);
    if (res.error) {
      process.stderr.write(`[innerbridge-mcp-stdio] Connection error: ${res.error.message}\n`);
      writeError(replyId, -32000, `无法连接到 InnerBridge MCP 服务（${mcpUrl}）：${res.error.message}`);
      return;
    }
    if (res.statusCode === 202 || (res.statusCode === 200 && !res.text)) {
      return;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      let msg = `HTTP ${res.statusCode}`;
      if (res.text) msg += `: ${res.text.slice(0, 300)}`;
      process.stderr.write(`[innerbridge-mcp-stdio] ${msg}\n`);
      writeError(replyId, -32000, msg);
      return;
    }
    let responseObj;
    try {
      responseObj = JSON.parse(res.text);
    } catch {
      writeError(replyId, -32000, 'Invalid JSON response from InnerBridge MCP server');
      return;
    }
    writeFrame(responseObj);
  } finally {
    inFlight -= 1;
    maybeExit();
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  handleLine(line);
});

rl.on('close', () => {
  stdinClosed = true;
  maybeExit();
});
