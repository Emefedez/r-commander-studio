#!/usr/bin/env node
'use strict';

/**
 * Lightweight zero-dependency stdio MCP server for R Commander Studio.
 * Allows AI agents to list/search R Commander commands, open & submit dialogs,
 * run R code, and inspect workspace datasets without driving the GUI.
 */

const readline = require('node:readline');
const { RcmdrService } = require('../main/rcmdr-service');
const { RRuntime } = require('../main/r-runtime');

const runtime = new RRuntime();
const rcmdr = new RcmdrService({ runtime });

async function getSnapshotSafe() {
  try {
    return await runtime.snapshot();
  } catch {
    return { datasets: {}, models: [], hclusts: [], objects: [] };
  }
}

const TOOLS = [
  {
    name: 'rcmdr_list_commands',
    description: 'Search or list R Commander Studio commands (371 dialogs & actions).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional filter text (matches id or label).' },
        lang: { type: 'string', enum: ['en', 'es'], default: 'en' }
      }
    }
  },
  {
    name: 'rcmdr_open_dialog',
    description: 'Open an R Commander command/dialog and return its fields, options, and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Command ID (e.g., Histogram, reorderFactor, ConvertVariables).' },
        activeDataset: { type: 'string' },
        activeModel: { type: 'string' },
        lang: { type: 'string', enum: ['en', 'es'], default: 'en' }
      },
      required: ['id']
    }
  },
  {
    name: 'rcmdr_submit_dialog',
    description: 'Submit an open dialog session with field values to generate R code (and optionally run it).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        values: { type: 'object' },
        run: { type: 'boolean', default: false }
      },
      required: ['sessionId', 'values']
    }
  },
  {
    name: 'r_eval',
    description: 'Evaluate R code in the R Commander Studio R runtime.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string' }
      },
      required: ['code']
    }
  },
  {
    name: 'r_snapshot',
    description: 'Return current R workspace datasets, variables, and models.',
    inputSchema: { type: 'object', properties: {} }
  }
];

async function handleToolCall(name, args = {}) {
  if (name === 'rcmdr_list_commands') {
    if (args.lang) rcmdr.setLanguage(args.lang === 'es' ? 'es' : 'en');
    const summary = rcmdr.getCatalogSummary();
    const q = String(args.query || '').trim().toLowerCase();
    const items = q
      ? summary.commands.filter((c) => c.id.toLowerCase().includes(q) || String(c.label || '').toLowerCase().includes(q))
      : summary.commands;
    return { count: items.length, commands: items.slice(0, 80) };
  }
  if (name === 'rcmdr_open_dialog') {
    const state = await getSnapshotSafe();
    return rcmdr.openCommand(args.id, {
      state,
      activeDataset: args.activeDataset || Object.keys(state.datasets || {})[0] || null,
      activeModel: args.activeModel || state.models?.[0]?.name || null,
      lang: args.lang === 'es' ? 'es' : 'en'
    });
  }
  if (name === 'rcmdr_submit_dialog') {
    const res = await rcmdr.submitDialog(args.sessionId, args.values || {}, {
      queryFn: (expr) => runtime.query(expr)
    });
    if (args.run && res?.ok && res.code) {
      const exec = await runtime.runCode({ code: res.code, require: res.pkgs || [] });
      return { ...res, execution: exec };
    }
    return res;
  }
  if (name === 'r_eval') {
    return runtime.runCode({ code: String(args.code || '') });
  }
  if (name === 'r_snapshot') {
    return getSnapshotSafe();
  }
  throw new Error(`Unknown tool: ${name}`);
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

if (require.main === module) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    const { id, method, params } = req;
    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'r-commander-studio-mcp', version: '0.1.38' }
          }
        });
      } else if (method === 'notifications/initialized') {
        // notification, no response
      } else if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      } else if (method === 'tools/call') {
        const data = await handleToolCall(params?.name, params?.arguments);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
        });
      } else if (id !== undefined) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      if (id !== undefined) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: err.message } });
      }
    }
  });
}

module.exports = { TOOLS, handleToolCall };
