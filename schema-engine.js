/*
 * Zero-Dependency OpenAPI (JSON & YAML) -> Standalone MCP Server Packager
 * + JSON -> Zod / Pydantic v2 Structured Output Code Generator
 * 100% In-Browser Execution. Default Gateway Examples: https://ccssb.cc/v1
 */
(function (global) {
  "use strict";

  function parseScalar(raw) {
    const t = raw.trim();
    if (t === "" || t === "~" || t === "null") return null;
    if (t === "true") return true;
    if (t === "false") return false;
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n");
    }
    if (t === "{}") return {};
    if (t === "[]") return [];
    if (t.startsWith("[") && t.endsWith("]")) {
      const inner = t.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map((x) => parseScalar(x));
    }
    if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(t)) return Number(t);
    return t;
  }

  function stripYamlComment(line) {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
      else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
        return line.slice(0, i);
      }
    }
    return line;
  }

  function parseSimpleYaml(yamlText) {
    const rawLines = yamlText.replace(/\r\n/g, "\n").split("\n");
    const lines = [];
    for (const rl of rawLines) {
      const cleaned = stripYamlComment(rl);
      if (!cleaned.trim() || cleaned.trim() === "---") continue;
      const indent = cleaned.match(/^ */)[0].length;
      lines.push({ indent, text: cleaned.trim() });
    }
    if (lines.length === 0) return {};

    function parseNode(idx, minIndent) {
      if (idx >= lines.length) return { val: null, next: idx };
      if (lines[idx].text.startsWith("- ") || lines[idx].text === "-") {
        return parseSeq(idx, lines[idx].indent);
      }
      return parseMap(idx, minIndent);
    }

    function parseSeq(idx, seqIndent) {
      const arr = [];
      let cur = idx;
      while (cur < lines.length && lines[cur].indent === seqIndent && (lines[cur].text.startsWith("- ") || lines[cur].text === "-")) {
        const rest = lines[cur].text.slice(1).trim();
        if (!rest) {
          cur++;
          if (cur < lines.length && lines[cur].indent > seqIndent) {
            const sub = parseNode(cur, lines[cur].indent);
            arr.push(sub.val);
            cur = sub.next;
          } else {
            arr.push(null);
          }
        } else if (rest.includes(":") && !rest.startsWith('"') && !rest.startsWith("'")) {
          const cIdx = rest.indexOf(":");
          const k = parseScalar(rest.slice(0, cIdx));
          const vRaw = rest.slice(cIdx + 1).trim();
          const itemObj = {};
          cur++;
          if (vRaw) {
            itemObj[k] = parseScalar(vRaw);
          } else if (cur < lines.length && lines[cur].indent > seqIndent + 2) {
            const sub = parseNode(cur, lines[cur].indent);
            itemObj[k] = sub.val;
            cur = sub.next;
          } else {
            itemObj[k] = {};
          }
          while (cur < lines.length && lines[cur].indent > seqIndent) {
            cur = parseMapFields(cur, lines[cur].indent, itemObj);
          }
          arr.push(itemObj);
        } else {
          arr.push(parseScalar(rest));
          cur++;
        }
      }
      return { val: arr, next: cur };
    }

    function parseMapFields(idx, mapIndent, target) {
      let cur = idx;
      while (cur < lines.length && lines[cur].indent === mapIndent && !lines[cur].text.startsWith("-")) {
        const line = lines[cur].text;
        const cIdx = line.indexOf(":");
        if (cIdx === -1) {
          cur++;
          continue;
        }
        const rawKey = line.slice(0, cIdx).trim();
        const k = String(parseScalar(rawKey));
        const rest = line.slice(cIdx + 1).trim();
        cur++;
        if (rest) {
          target[k] = parseScalar(rest);
        } else if (cur < lines.length && lines[cur].indent > mapIndent) {
          const sub = parseNode(cur, lines[cur].indent);
          target[k] = sub.val;
          cur = sub.next;
        } else {
          target[k] = {};
        }
      }
      return cur;
    }

    function parseMap(idx, minIndent) {
      const obj = {};
      const next = parseMapFields(idx, lines[idx].indent >= minIndent ? lines[idx].indent : minIndent, obj);
      return { val: obj, next };
    }

    return parseNode(0, lines[0].indent).val;
  }

  function parseYamlOrJson(raw) {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error("Empty input specification");
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return JSON.parse(trimmed);
    }
    return parseSimpleYaml(trimmed);
  }

  function resolveRef(rootSpec, schema, depth) {
    if (!schema || typeof schema !== "object" || (depth || 0) > 5) return schema || { type: "object" };
    if (schema.$ref && typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
      const parts = schema.$ref.slice(2).split("/");
      let target = rootSpec;
      for (const p of parts) {
        target = target && target[p];
      }
      if (target) return resolveRef(rootSpec, target, (depth || 0) + 1);
      return { type: "object" };
    }
    const copy = Array.isArray(schema) ? [] : {};
    for (const [k, v] of Object.entries(schema)) {
      if (v && typeof v === "object") {
        copy[k] = resolveRef(rootSpec, v, (depth || 0) + 1);
      } else {
        copy[k] = v;
      }
    }
    return copy;
  }

  function sanitizeToolName(str) {
    return (
      str
        .replace(/[^A-Za-z0-9_]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .toLowerCase()
        .slice(0, 60) || "api_call"
    );
  }

  function parseOpenApiToTools(spec) {
    if (!spec || typeof spec !== "object" || !spec.paths) {
      throw new Error("Invalid OpenAPI/Swagger document: missing 'paths' object.");
    }
    const title = (spec.info && spec.info.title) || "Custom API";
    const version = (spec.info && spec.info.version) || "1.0.0";
    let baseUrl = "https://ccssb.cc/v1";
    if (Array.isArray(spec.servers) && spec.servers[0] && spec.servers[0].url) {
      baseUrl = String(spec.servers[0].url).replace(/\/+$/, "");
    } else if (spec.host) {
      const scheme = (Array.isArray(spec.schemes) && spec.schemes[0]) || "https";
      baseUrl = scheme + "://" + spec.host + (spec.basePath || "").replace(/\/+$/, "");
    }

    const methods = ["get", "post", "put", "patch", "delete"];
    const tools = [];
    const usedNames = new Set();

    for (const [routePath, pathItem] of Object.entries(spec.paths)) {
      if (!pathItem || typeof pathItem !== "object") continue;
      const sharedParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

      for (const method of methods) {
        const op = pathItem[method];
        if (!op || typeof op !== "object") continue;

        let rawName = op.operationId || `${method}_${routePath}`;
        let name = sanitizeToolName(rawName);
        if (usedNames.has(name)) name = `${name}_${tools.length + 1}`;
        usedNames.add(name);

        const desc = String(op.summary || op.description || `${method.toUpperCase()} ${routePath}`).trim();
        const allParams = sharedParams.concat(Array.isArray(op.parameters) ? op.parameters : []);

        const properties = {};
        const required = [];
        const pathParams = [];
        const queryParams = [];

        for (const rawP of allParams) {
          const p = resolveRef(spec, rawP, 0);
          if (!p || !p.name) continue;
          const pSchema = p.schema ? resolveRef(spec, p.schema, 0) : { type: p.type || "string" };
          properties[p.name] = {
            type: pSchema.type || "string",
            description: p.description || `${p.in || "query"} parameter ${p.name}`
          };
          if (pSchema.enum) properties[p.name].enum = pSchema.enum;
          if (p.required || p.in === "path") required.push(p.name);
          if (p.in === "path") pathParams.push(p.name);
          else if (p.in === "query") queryParams.push(p.name);
        }

        let hasJsonBody = false;
        const bodyProps = [];
        if (op.requestBody) {
          const rb = resolveRef(spec, op.requestBody, 0);
          const jsonMedia = rb.content && (rb.content["application/json"] || Object.values(rb.content)[0]);
          if (jsonMedia && jsonMedia.schema) {
            hasJsonBody = true;
            const bSchema = resolveRef(spec, jsonMedia.schema, 0);
            if (bSchema.properties && typeof bSchema.properties === "object") {
              for (const [bk, bv] of Object.entries(bSchema.properties)) {
                properties[bk] = bv;
                bodyProps.push(bk);
              }
              if (Array.isArray(bSchema.required)) {
                for (const rKey of bSchema.required) {
                  if (!required.includes(rKey)) required.push(rKey);
                }
              }
            } else {
              properties.body = { type: "object", description: "JSON request body" };
              bodyProps.push("body");
            }
          }
        }

        tools.push({
          name,
          method: method.toUpperCase(),
          path: routePath,
          description: desc,
          pathParams,
          queryParams,
          hasJsonBody,
          bodyProps,
          inputSchema: {
            type: "object",
            properties,
            ...(required.length > 0 ? { required } : {})
          }
        });
      }
    }

    if (tools.length === 0) {
      throw new Error("No HTTP operations (GET/POST/PUT/PATCH/DELETE) found in OpenAPI paths.");
    }

    const serverSlug = sanitizeToolName(title).replace(/_/g, "-") || "custom-openapi-mcp";
    return { title, version, baseUrl, serverSlug, tools };
  }

  function generateZeroDepNodeMcp(parsed) {
    const toolsJson = JSON.stringify(
      parsed.tools.map((t) => ({
        name: t.name,
        description: `[${t.method} ${t.path}] ${t.description}`,
        inputSchema: t.inputSchema
      })),
      null,
      2
    );
    const routesMetaJson = JSON.stringify(
      Object.fromEntries(
        parsed.tools.map((t) => [
          t.name,
          {
            method: t.method,
            path: t.path,
            pathParams: t.pathParams,
            queryParams: t.queryParams,
            hasJsonBody: t.hasJsonBody,
            bodyProps: t.bodyProps
          }
        ])
      ),
      null,
      2
    );

    return `#!/usr/bin/env node
/**
 * Zero-Dependency Standalone MCP Server (JSON-RPC 2.0 over stdio)
 * Generated from OpenAPI: ${parsed.title} (v${parsed.version})
 * Run directly with Node.js 18+:  node server.mjs   (0 npm packages required!)
 */
import readline from "node:readline";

const API_BASE_URL = (process.env.API_BASE_URL || "${parsed.baseUrl}").replace(/\\/+$/, "");
const API_BEARER_TOKEN = process.env.API_BEARER_TOKEN || "";

const TOOLS = ${toolsJson};

const ROUTES = ${routesMetaJson};

async function executeHttpTool(name, args = {}) {
  const route = ROUTES[name];
  if (!route) throw new Error(\`Unknown MCP tool: \${name}\`);

  let urlPath = route.path;
  for (const p of route.pathParams) {
    urlPath = urlPath.replace(\`{\${p}}\`, encodeURIComponent(String(args[p] ?? "")));
  }

  const qs = new URLSearchParams();
  for (const q of route.queryParams) {
    if (args[q] !== undefined && args[q] !== null) qs.set(q, String(args[q]));
  }
  const fullUrl = API_BASE_URL + urlPath + (qs.toString() ? \`?\${qs.toString()}\` : "");

  const headers = { "Accept": "application/json" };
  if (API_BEARER_TOKEN) headers["Authorization"] = \`Bearer \${API_BEARER_TOKEN}\`;

  let body;
  if (route.hasJsonBody) {
    headers["Content-Type"] = "application/json";
    if (route.bodyProps.length === 1 && route.bodyProps[0] === "body" && args.body) {
      body = JSON.stringify(args.body);
    } else {
      const payload = {};
      for (const k of route.bodyProps) {
        if (args[k] !== undefined) payload[k] = args[k];
      }
      body = JSON.stringify(payload);
    }
  }

  const res = await fetch(fullUrl, { method: route.method, headers, body });
  const text = await res.text();
  return { status: res.status, ok: res.ok, body: text };
}

function sendJsonRpc(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined || req.id === null) return;

  try {
    if (req.method === "initialize") {
      sendJsonRpc({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "${parsed.serverSlug}", version: "${parsed.version}" }
        }
      });
    } else if (req.method === "tools/list") {
      sendJsonRpc({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } });
    } else if (req.method === "tools/call") {
      const { name, arguments: toolArgs } = req.params || {};
      const out = await executeHttpTool(name, toolArgs || {});
      sendJsonRpc({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          isError: !out.ok
        }
      });
    } else if (req.method === "ping") {
      sendJsonRpc({ jsonrpc: "2.0", id: req.id, result: {} });
    } else {
      sendJsonRpc({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: \`Method not found: \${req.method}\` }
      });
    }
  } catch (err) {
    sendJsonRpc({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
    });
  }
});
`;
  }

  function generateMcpClientConfig(parsed) {
    return JSON.stringify(
      {
        mcpServers: {
          [parsed.serverSlug]: {
            command: "node",
            args: ["./server.mjs"],
            env: {
              API_BASE_URL: parsed.baseUrl,
              API_BEARER_TOKEN: "your-upstream-service-token"
            }
          }
        }
      },
      null,
      2
    );
  }

  function generateOpenAiToolRunner(parsed) {
    const oaiTools = parsed.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: `[${t.method} ${t.path}] ${t.description}`,
        parameters: t.inputSchema
      }
    }));

    return `/**
 * Multi-Tool Agent Loop Benchmark Runner (OpenAI SDK -> 0.08x CCSSB Source Pool)
 * Runs all ${parsed.tools.length} tools extracted from "${parsed.title}" at ¥0.64 / 1M input tokens
 */
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://ccssb.cc/v1", // GPT-6.3AStra专属分组 (0.08x) / Pure Pro (0.17x)
  apiKey: process.env.CCSSB_API_KEY || "sk-your-ccssb-key",
});

const tools = ${JSON.stringify(oaiTools, null, 2)};

const response = await client.chat.completions.create({
  model: "gpt-6.3-astra",
  messages: [
    { role: "user", content: "Inspect available ${parsed.title} tools and run the appropriate action." }
  ],
  tools,
  tool_choice: "auto",
});

console.log(JSON.stringify(response.choices[0].message, null, 2));
`;
  }

  function generateShellBundle(parsed) {
    const mjs = generateZeroDepNodeMcp(parsed);
    const cfg = generateMcpClientConfig(parsed);
    const runner = generateOpenAiToolRunner(parsed);
    return `#!/usr/bin/env bash
# Zero-Dependency MCP Server Bundle for: ${parsed.title}
# Usage: bash install-${parsed.serverSlug}.sh && node ${parsed.serverSlug}/server.mjs
set -euo pipefail
mkdir -p "${parsed.serverSlug}"

cat << 'EOF_SERVER' > "${parsed.serverSlug}/server.mjs"
${mjs}
EOF_SERVER
chmod +x "${parsed.serverSlug}/server.mjs"

cat << 'EOF_CONFIG' > "${parsed.serverSlug}/mcp_config.json"
${cfg}
EOF_CONFIG

cat << 'EOF_RUNNER' > "${parsed.serverSlug}/agent-test-ccssb.mjs"
${runner}
EOF_RUNNER

echo "[OK] Unpacked zero-dependency MCP server into ./${parsed.serverSlug}/"
echo "  1) Start stdio MCP server:  node ./${parsed.serverSlug}/server.mjs"
echo "  2) Claude Code / Cursor config: ./${parsed.serverSlug}/mcp_config.json"
`;
  }

  function pascalCase(str) {
    return (
      str
        .replace(/[^A-Za-z0-9]+/g, " ")
        .trim()
        .split(/\s+/)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join("") || "Item"
    );
  }

  function generateZodFromJson(sampleVal, rootName) {
    const rName = pascalCase(rootName || "ExtractedResult");
    const defs = [];
    const seenNames = new Set();

    function uniqueName(base) {
      let n = pascalCase(base);
      let idx = 2;
      while (seenNames.has(n)) n = pascalCase(base) + idx++;
      seenNames.add(n);
      return n;
    }

    function inferZod(val, hintName) {
      if (val === null || val === undefined) return "z.string().nullable()";
      if (typeof val === "boolean") return "z.boolean()";
      if (typeof val === "number") return Number.isInteger(val) ? "z.number().int()" : "z.number()";
      if (typeof val === "string") return "z.string()";
      if (Array.isArray(val)) {
        if (val.length === 0) return "z.array(z.unknown())";
        return `z.array(${inferZod(val[0], hintName.replace(/s$/i, "") || "Item")})`;
      }
      if (typeof val === "object") {
        const schemaName = uniqueName(hintName) + "Schema";
        const fields = Object.entries(val).map(([k, v]) => {
          const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
          return `  ${safeKey}: ${inferZod(v, k)},`;
        });
        defs.push(`const ${schemaName} = z.object({\n${fields.join("\n")}\n});`);
        return schemaName;
      }
      return "z.unknown()";
    }

    const topRef = inferZod(sampleVal, rName);
    return `import OpenAI from "openai";
import { z } from "zod";
import { zodResponseFormat } from "openai/helpers/zod";

${defs.join("\n\n")}

export type ${rName} = z.infer<typeof ${topRef}>;

// Drop-in OpenAI Structured Outputs call via CCSSB 0.08x GPT-6.3 Astra Pool
const client = new OpenAI({
  baseURL: "https://ccssb.cc/v1",
  apiKey: process.env.CCSSB_API_KEY || "sk-your-ccssb-key",
});

const completion = await client.beta.chat.completions.parse({
  model: "gpt-6.3-astra",
  messages: [
    { role: "system", content: "Extract structured data strictly matching the schema." },
    { role: "user", content: "Parse raw input text here..." },
  ],
  response_format: zodResponseFormat(${topRef}, "${rName.toLowerCase()}"),
});

console.log(completion.choices[0].message.parsed);
`;
  }

  function generatePydanticFromJson(sampleVal, rootName) {
    const rName = pascalCase(rootName || "ExtractedResult");
    const classes = [];
    const seenNames = new Set();

    function uniqueClass(base) {
      let n = pascalCase(base);
      let idx = 2;
      while (seenNames.has(n)) n = pascalCase(base) + idx++;
      seenNames.add(n);
      return n;
    }

    function pyKey(k) {
      return /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : k.replace(/[^A-Za-z0-9_]/g, "_");
    }

    function inferPy(val, hintName) {
      if (val === null || val === undefined) return "Optional[str]";
      if (typeof val === "boolean") return "bool";
      if (typeof val === "number") return Number.isInteger(val) ? "int" : "float";
      if (typeof val === "string") return "str";
      if (Array.isArray(val)) {
        if (val.length === 0) return "List[Any]";
        return `List[${inferPy(val[0], hintName.replace(/s$/i, "") || "Item")}]`;
      }
      if (typeof val === "object") {
        const clsName = uniqueClass(hintName);
        const entries = Object.entries(val);
        const lines = entries.length
          ? entries.map(([k, v]) => {
              const pk = pyKey(k);
              const t = inferPy(v, k);
              if (pk !== k) return `    ${pk}: ${t} = Field(alias=${JSON.stringify(k)})`;
              return `    ${pk}: ${t}`;
            })
          : ["    pass"];
        classes.push(`class ${clsName}(BaseModel):\n${lines.join("\n")}`);
        return clsName;
      }
      return "Any";
    }

    const topCls = inferPy(sampleVal, rName);
    return `import os
from typing import Any, List, Optional
from openai import OpenAI
from pydantic import BaseModel, Field

${classes.join("\n\n\n")}


# Drop-in OpenAI Structured Outputs call via CCSSB 0.08x GPT-6.3 Astra Pool
client = OpenAI(
    base_url="https://ccssb.cc/v1",
    api_key=os.environ.get("CCSSB_API_KEY", "sk-your-ccssb-key"),
)

completion = client.beta.chat.completions.parse(
    model="gpt-6.3-astra",
    messages=[
        {"role": "system", "content": "Extract structured data strictly matching the schema."},
        {"role": "user", "content": "Parse raw input text here..."},
    ],
    response_format=${topCls},
)

result: ${topCls} = completion.choices[0].message.parsed
print(result.model_dump_json(indent=2))
`;
  }

  const OPENAPI_PRESETS = {
    billing_json: JSON.stringify(
      {
        openapi: "3.0.3",
        info: { title: "AI Gateway & Quota Billing API", version: "2.1.0" },
        servers: [{ url: "https://ccssb.cc/v1" }],
        paths: {
          "/models": {
            get: {
              operationId: "list_available_models",
              summary: "List active upstream LLM and video generation models"
            }
          },
          "/chat/completions": {
            post: {
              operationId: "create_chat_completion",
              summary: "Execute OpenAI-compatible chat completion or function call",
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["model", "prompt"],
                      properties: {
                        model: { type: "string", description: "Target model ID (e.g. gpt-6.3-astra)" },
                        prompt: { type: "string", description: "User instruction payload" },
                        temperature: { type: "number", description: "Sampling temperature" }
                      }
                    }
                  }
                }
              }
            }
          },
          "/subaccounts/{subId}/quota": {
            patch: {
              operationId: "update_subaccount_monthly_quota",
              summary: "Adjust monthly auto-refill quota ceiling for a team sub-account",
              parameters: [{ name: "subId", in: "path", required: true, schema: { type: "string" } }],
              requestBody: {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["monthlyQuotaCny"],
                      properties: {
                        monthlyQuotaCny: { type: "number" },
                        autoReset: { type: "boolean" }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      null,
      2
    ),
    rag_yaml: `openapi: 3.1.0
info:
  title: Hybrid Vector RAG Service
  version: 1.4.0
servers:
  - url: https://ccssb.cc/v1
paths:
  /collections/{collection}/query:
    post:
      operationId: search_vector_chunks
      summary: Semantic + BM25 hybrid retrieval over indexed docs
      parameters:
        - name: collection
          in: path
          required: true
          schema:
            type: string
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [query, top_k]
              properties:
                query:
                  type: string
                top_k:
                  type: integer
                rerank:
                  type: boolean
  /documents/{docId}:
    delete:
      operationId: delete_indexed_document
      summary: Purge a document and its embeddings by ID
      parameters:
        - name: docId
          in: path
          required: true
          schema:
            type: string`
  };

  const JSON_SCHEMA_PRESETS = {
    invoice_extract: {
      vendor_name: "Acme Cloud Infrastructure Ltd.",
      invoice_number: "INV-2026-88412",
      currency: "CNY",
      total_amount: 4850.0,
      vat_eligible: true,
      line_items: [
        { model_group: "gpt-6.3-astra-0.08x", million_tokens: 1250, subtotal: 2480.0 },
        { model_group: "seedance-2.5-pro-video", clips_count: 850, subtotal: 2370.0 }
      ],
      audit_metadata: {
        confidence_score: 0.99,
        reviewed_by_agent: true,
        warnings: null
      }
    },
    pr_security_audit: {
      repository: "org/payment-gateway",
      risk_level: "high",
      blocking_merge: true,
      findings: [
        {
          file: "src/auth/jwt.ts",
          line: 74,
          cwe_id: "CWE-347",
          summary: "Missing algorithm pin in token verification",
          suggested_patch: "Specify algorithms: ['RS256'] explicitly"
        }
      ]
    }
  };

  global.OpenApiMcpZod = {
    parseYamlOrJson,
    parseOpenApiToTools,
    generateZeroDepNodeMcp,
    generateMcpClientConfig,
    generateOpenAiToolRunner,
    generateShellBundle,
    generateZodFromJson,
    generatePydanticFromJson,
    OPENAPI_PRESETS,
    JSON_SCHEMA_PRESETS
  };
})(window);
