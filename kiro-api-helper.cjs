const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const https = require("https");
const { URL } = require("url");
const { CodeWhispererStreaming, GenerateAssistantResponseCommand } = require("@aws/codewhisperer-streaming-client");
const { SSOOIDCClient, CreateTokenCommand } = require("@aws-sdk/client-sso-oidc");

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
}

function parseJson(text) {
  return JSON.parse(text);
}

function writeJson(payload) {
  process.stdout.write(JSON.stringify(payload));
}

function makeError(statusCode, message, detail) {
  return {
    statusCode,
    body: JSON.stringify({
      error: message,
      ...(detail ? { detail } : {})
    })
  };
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJsonFile(filePath, payload) {
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function tokenExpiresSoon(token, offsetSeconds = 300) {
  if (!token?.expiresAt) {
    return true;
  }

  return new Date(token.expiresAt).getTime() <= Date.now() + offsetSeconds * 1000;
}

async function refreshTokenIfNeeded(tokenFilePath, registrationCacheDirectory) {
  const token = readJsonFile(tokenFilePath);
  if (!tokenExpiresSoon(token)) {
    return token;
  }

  if (!token.refreshToken || !token.clientIdHash) {
    throw new Error("Cached Kiro token cannot be refreshed");
  }

  const region = token.region || "us-east-1";
  const registrationPath = path.join(registrationCacheDirectory, `${token.clientIdHash}.json`);
  if (!fs.existsSync(registrationPath)) {
    throw new Error(`Client registration cache not found: ${registrationPath}`);
  }

  const registration = readJsonFile(registrationPath);
  const oidc = new SSOOIDCClient({ region });
  const response = await oidc.send(new CreateTokenCommand({
    clientId: registration.clientId,
    clientSecret: registration.clientSecret,
    grantType: "refresh_token",
    refreshToken: token.refreshToken
  }));

  const refreshed = {
    ...token,
    accessToken: response.accessToken,
    refreshToken: response.refreshToken || token.refreshToken,
    expiresAt: new Date(Date.now() + (response.expiresIn || 3600) * 1000).toISOString()
  };

  writeJsonFile(tokenFilePath, refreshed);
  return refreshed;
}

function extractTextParts(content) {
  if (typeof content === "string") {
    return [content];
  }

  if (!Array.isArray(content)) {
    return [];
  }

  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text);
}

function imageFormatFromMediaType(mediaType) {
  const normalized = String(mediaType || "").toLowerCase();
  if (normalized.includes("png")) return "png";
  if (normalized.includes("gif")) return "gif";
  if (normalized.includes("webp")) return "webp";
  return "jpeg";
}

function extractImages(content) {
  if (!Array.isArray(content)) {
    return [];
  }

  return content
    .filter((part) => part && part.type === "image" && part.source?.type === "base64" && typeof part.source.data === "string")
    .map((part) => ({
      format: imageFormatFromMediaType(part.source.media_type),
      source: {
        bytes: Buffer.from(part.source.data, "base64")
      }
    }));
}

function extractToolUses(content) {
  if (!Array.isArray(content)) {
    return [];
  }

  return content
    .filter((part) => part && part.type === "tool_use")
    .map((part, index) => ({
      toolUseId: part.id || `toolu_${index + 1}`,
      name: part.name,
      input: part.input || {}
    }))
    .filter((toolUse) => toolUse.name);
}

function toolResultContentToText(result) {
  if (typeof result === "string") {
    return result;
  }

  if (Array.isArray(result)) {
    return result
      .map((entry) => {
        if (typeof entry === "string") {
          return entry;
        }

        if (entry?.type === "text" && typeof entry.text === "string") {
          return entry.text;
        }

        return JSON.stringify(entry);
      })
      .join("\n\n");
  }

  if (result && typeof result === "object") {
    return JSON.stringify(result);
  }

  return "";
}

function extractToolResults(content) {
  if (!Array.isArray(content)) {
    return [];
  }

  return content
    .filter((part) => part && part.type === "tool_result")
    .map((part) => ({
      toolUseId: part.tool_use_id,
      content: [{ text: toolResultContentToText(part.content) }],
      status: part.is_error ? "error" : "success"
    }))
    .filter((toolResult) => toolResult.toolUseId);
}

function toolHistoryAsText(content) {
  if (!Array.isArray(content)) {
    return [];
  }

  return content
    .map((part) => {
      if (!part || typeof part !== "object") {
        return null;
      }

      if (part.type === "tool_use") {
        return [
          `[Tool use: ${part.name || "tool"}]`,
          part.id ? `id: ${part.id}` : null,
          `input: ${JSON.stringify(part.input || {})}`
        ].filter(Boolean).join("\n");
      }

      if (part.type === "tool_result") {
        return [
          `[Tool result${part.tool_use_id ? ` for ${part.tool_use_id}` : ""}${part.is_error ? " (error)" : ""}]`,
          toolResultContentToText(part.content)
        ].filter(Boolean).join("\n");
      }

      return null;
    })
    .filter(Boolean);
}

function extractThinkingBlock(content) {
  if (!Array.isArray(content)) {
    return null;
  }

  const part = content.find(
    (item) =>
      item &&
      item.type === "thinking" &&
      typeof item.thinking === "string" &&
      item.thinking.length > 0 &&
      typeof item.signature === "string" &&
      item.signature.length > 0
  );

  if (!part) {
    return null;
  }

  return {
    reasoningText: {
      text: part.thinking,
      signature: part.signature
    }
  };
}

function convertClaudeMessageToKiroMessage(message, options = {}) {
  const textParts = extractTextParts(message.content);
  const text = [
    ...textParts,
    ...(options.preserveToolBlocks === false ? toolHistoryAsText(message.content) : [])
  ].join("\n\n");
  const images = extractImages(message.content);
  const toolUses = options.preserveToolBlocks === false ? [] : extractToolUses(message.content);
  const toolResults = options.preserveToolBlocks === false ? [] : extractToolResults(message.content);
  const reasoningContent = extractThinkingBlock(message.content);

  if (message.role === "assistant") {
    return {
      assistantResponseMessage: {
        content: text,
        ...(reasoningContent ? { reasoningContent } : {}),
        ...(toolUses.length > 0 ? { toolUses } : {})
      }
    };
  }

  return {
    userInputMessage: {
      content: text,
      origin: "AI_EDITOR",
      ...(options.modelId ? { modelId: options.modelId } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(toolResults.length > 0
        ? {
            userInputMessageContext: {
              toolResults
            }
          }
        : {})
    }
  };
}

const MAX_KIRO_TOOL_DESCRIPTION_CHARS = 9000;

function convertClaudeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return { kiroTools: undefined, overflowDocs: [] };
  }

  const overflowDocs = [];
  const converted = tools
    .map((tool) => {
      if (!tool?.name) {
        return null;
      }

      const rawDesc = typeof tool.description === "string" && tool.description.trim().length > 0
        ? tool.description
        : tool.name;

      let shortDesc = rawDesc;
      if (rawDesc.length > MAX_KIRO_TOOL_DESCRIPTION_CHARS) {
        shortDesc =
          rawDesc.slice(0, MAX_KIRO_TOOL_DESCRIPTION_CHARS) +
          `\n\n[Full tool documentation continued in System Instructions under "Extended Tool Documentation: ${tool.name}"]`;
        overflowDocs.push(
          `[Extended Tool Documentation: ${tool.name}]\n${rawDesc.slice(MAX_KIRO_TOOL_DESCRIPTION_CHARS)}`
        );
      }

      return {
        toolSpecification: {
          name: tool.name,
          description: shortDesc,
          inputSchema: {
            json: tool.input_schema || { type: "object", properties: {} }
          }
        }
      };
    })
    .filter(Boolean);

  return {
    kiroTools: converted.length > 0 ? converted : undefined,
    overflowDocs
  };
}

const KNOWN_KIRO_MODELS = new Set([
  "auto",
  "claude-sonnet-4.6",
  "claude-opus-4.5",
  "claude-sonnet-4.5",
  "claude-haiku-4.5",
  "deepseek-3.2",
  "minimax-m2.5",
  "minimax-m2.1",
  "glm-5",
  "qwen3-coder-next"
]);

function requestWantsThinking(request) {
  if (!request || typeof request !== "object") {
    return false;
  }
  if (request.thinking && typeof request.thinking === "object") {
    return request.thinking.type !== "disabled";
  }
  if (request.output_config && typeof request.output_config.effort === "string") {
    return request.output_config.effort !== "none";
  }
  if (typeof request.reasoning_effort === "string") {
    return request.reasoning_effort !== "none";
  }
  return false;
}

function resolveKiroModelId(requestedModel, defaultModel, wantsThinking) {
  const fallback = KNOWN_KIRO_MODELS.has(String(defaultModel || "").trim().toLowerCase())
    ? String(defaultModel).trim().toLowerCase()
    : "claude-sonnet-4.6";

  const m = String(requestedModel || "").trim().toLowerCase();
  if (!m) {
    return wantsThinking && fallback === "auto" ? "claude-sonnet-4.6" : fallback;
  }

  if (KNOWN_KIRO_MODELS.has(m)) {
    if (m === "auto" && wantsThinking) {
      return "claude-sonnet-4.6";
    }
    return m;
  }

  // Kiro 目录里没有的模型名（如 Claude 5 系列）：按档位就近映射到 Kiro 实际可用的模型。
  // 不能因为请求带了 thinking 就把 Opus 降级成 Sonnet，档位必须保持一致。
  if (m.includes("opus")) {
    return "claude-opus-4.5";
  }
  if (m.includes("haiku")) {
    return "claude-haiku-4.5";
  }
  if (m.includes("sonnet-4-5") || m.includes("sonnet-4.5")) {
    return "claude-sonnet-4.5";
  }
  if (m.includes("sonnet")) {
    return "claude-sonnet-4.6";
  }

  // OpenAI / Codex model aliases (e.g. gpt-6.2-sol, gpt-5, o3, codex-*) -> claude-sonnet-4.6
  if (wantsThinking) {
    return "claude-sonnet-4.6";
  }
  return fallback;
}

function mapEffortForKiro(rawEffort, budgetTokens) {
  const normalized = String(rawEffort || "").trim().toLowerCase();
  if (normalized === "minimal" || normalized === "low") return "low";
  if (normalized === "medium") return "medium";
  if (normalized === "high") return "high";
  if (normalized === "xhigh" || normalized === "max" || normalized === "ultra") return "max";

  if (typeof budgetTokens === "number" && budgetTokens > 0) {
    if (budgetTokens <= 4096) return "low";
    if (budgetTokens <= 12000) return "medium";
    if (budgetTokens <= 20000) return "high";
    return "max";
  }

  return "high";
}

function buildAdditionalModelRequestFields(request, resolvedModelId) {
  // Currently Kiro's ListAvailableModels exposes additionalModelRequestFieldsSchema on claude-sonnet-4.6
  if (resolvedModelId !== "claude-sonnet-4.6") {
    return undefined;
  }

  if (!requestWantsThinking(request)) {
    return undefined;
  }

  const rawEffort = request.output_config?.effort || request.reasoning_effort;
  const budgetTokens = request.thinking?.budget_tokens;
  const effort = mapEffortForKiro(rawEffort, budgetTokens);

  const fields = {
    thinking: {
      type: "adaptive",
      display: "summarized"
    },
    output_config: {
      effort
    }
  };

  if (typeof request.max_tokens === "number" && request.max_tokens >= 1024) {
    fields.max_tokens = Math.min(Math.floor(request.max_tokens), 64000);
  }

  return fields;
}

function normalizeClaudeRequest(request, extraSystemDocs = []) {
  const messages = Array.isArray(request.messages)
    ? request.messages.map((m) => ({ ...m }))
    : [];
  const baseSystemText = typeof request.system === "string"
    ? request.system
    : Array.isArray(request.system)
      ? request.system
          .filter((part) => part?.type === "text" && typeof part.text === "string")
          .map((part) => part.text)
          .join("\n\n")
      : "";

  const systemText = [baseSystemText, ...extraSystemDocs].filter(Boolean).join("\n\n");

  if (systemText) {
    const firstUserIndex = messages.findIndex((message) => message.role === "user");
    if (firstUserIndex >= 0) {
      const first = messages[firstUserIndex];
      if (typeof first.content === "string") {
        first.content = `[System Instructions]\n${systemText}\n\n${first.content}`;
      } else if (Array.isArray(first.content)) {
        first.content = [
          { type: "text", text: `[System Instructions]\n${systemText}` },
          ...first.content
        ];
      }
    } else {
      messages.unshift({
        role: "user",
        content: `[System Instructions]\n${systemText}`
      });
    }
  }

  return {
    ...request,
    messages
  };
}

function buildConversationState(request, resolvedModelId) {
  const { kiroTools: tools, overflowDocs } = convertClaudeTools(request.tools);
  const normalized = normalizeClaudeRequest(request, overflowDocs);
  const kiroMessages = normalized.messages.map((message) =>
    convertClaudeMessageToKiroMessage(message, {
      preserveToolBlocks: Boolean(tools),
      modelId: resolvedModelId
    })
  );

  if (kiroMessages.length === 0) {
    throw new Error("No messages provided");
  }

  if (!kiroMessages[kiroMessages.length - 1].userInputMessage) {
    kiroMessages.push({
      userInputMessage: {
        content: "Continue.",
        origin: "AI_EDITOR",
        ...(resolvedModelId ? { modelId: resolvedModelId } : {})
      }
    });
  }

  const currentMessage = kiroMessages[kiroMessages.length - 1];

  if (tools) {
    currentMessage.userInputMessage.userInputMessageContext = {
      ...(currentMessage.userInputMessage.userInputMessageContext || {}),
      tools
    };
  }

  return {
    conversationId: crypto.randomUUID(),
    currentMessage,
    history: kiroMessages.slice(0, -1),
    chatTriggerType: "MANUAL"
  };
}

function mergeToolInput(existing, incoming) {
  if (incoming === undefined || incoming === null) {
    return existing;
  }

  if (typeof incoming === "string") {
    return `${typeof existing === "string" ? existing : ""}${incoming}`;
  }

  if (typeof existing === "string") {
    return incoming;
  }

  if (typeof incoming === "object") {
    return {
      ...(existing && typeof existing === "object" ? existing : {}),
      ...incoming
    };
  }

  return incoming;
}

function estimateTokens(text) {
  if (!text) return 0;
  let count = 0;
  for (const ch of text) {
    count += ch.charCodeAt(0) > 0x7f ? 0.6 : 0.25;
  }
  return Math.ceil(count);
}

function estimateInputTokens(request) {
  let text = "";
  if (request.system) {
    if (typeof request.system === "string") {
      text += request.system;
    } else if (Array.isArray(request.system)) {
      for (const block of request.system) {
        if (block.text) text += block.text;
      }
    }
  }
  if (Array.isArray(request.messages)) {
    text += JSON.stringify(request.messages);
  }
  if (Array.isArray(request.tools)) {
    text += JSON.stringify(request.tools);
  }
  return estimateTokens(text);
}

/**
 * Extract XML-formatted tool calls from text output.
 * Some models output tool calls in XML format instead of via toolUseEvent.
 * Supported formats:
 *   - Standard: [invoke name="Tool"][parameter name="p"]value[/parameter][/invoke]
 *   - Anthropic style: [antml:invoke name="Tool"][antml:parameter name="p"]value[/antml:parameter][/antml:invoke]
 *   - Function calls style: [antml:function_calls][antml:invoke]...[/antml:invoke][/antml:function_calls]
 * (Note: XML tags shown with [] to avoid parsing issues in source)
 * Returns { cleanedText, extractedTools }
 */
function extractXmlToolCalls(text) {
  if (!text || typeof text !== "string") {
    return { cleanedText: text || "", extractedTools: [] };
  }

  const extractedTools = [];
  let cleanedText = text;

  // Pattern 1: antml:function_calls wrapper with antml:invoke blocks
  const functionCallsPattern = /<function_calls>([\s\S]*?)<\/antml:function_calls>/gi;
  const invokePattern = /<invoke\s+name="([^"]+)">([\s\S]*?)<\/antml:invoke>/gi;
  const paramPattern = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/antml:parameter>/gi;

  // Pattern 2: Simple invoke blocks (without antml: prefix)
  const simpleInvokePattern = /<invoke\s+name="([^"]+)">([\s\S]*?)<\/invoke>/gi;
  const simpleParamPattern = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/parameter>/gi;

  // First, try to extract from antml:function_calls wrapper
  let functionCallsMatch;
  while ((functionCallsMatch = functionCallsPattern.exec(text)) !== null) {
    const innerContent = functionCallsMatch[1];
    let invokeMatch;
    const localInvokePattern = /<invoke\s+name="([^"]+)">([\s\S]*?)<\/antml:invoke>/gi;

    while ((invokeMatch = localInvokePattern.exec(innerContent)) !== null) {
      const toolName = invokeMatch[1];
      const paramsContent = invokeMatch[2];
      const params = {};

      let paramMatch;
      const localParamPattern = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/antml:parameter>/gi;
      while ((paramMatch = localParamPattern.exec(paramsContent)) !== null) {
        const paramName = paramMatch[1];
        let paramValue = paramMatch[2];

        // Try to parse as JSON if it looks like JSON
        if (paramValue.trim().startsWith("{") || paramValue.trim().startsWith("[")) {
          try {
            paramValue = JSON.parse(paramValue);
          } catch {
            // Keep as string
          }
        }
        params[paramName] = paramValue;
      }

      extractedTools.push({
        id: `toolu_xml_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
        name: toolName,
        input: params
      });
    }

    // Remove the matched function_calls block from text
    cleanedText = cleanedText.replace(functionCallsMatch[0], "");
  }

  // Also try standalone antml:invoke blocks (not wrapped in function_calls)
  let standaloneInvokeMatch;
  const standaloneInvokePattern = /<invoke\s+name="([^"]+)">([\s\S]*?)<\/antml:invoke>/gi;
  while ((standaloneInvokeMatch = standaloneInvokePattern.exec(cleanedText)) !== null) {
    const toolName = standaloneInvokeMatch[1];
    const paramsContent = standaloneInvokeMatch[2];
    const params = {};

    let paramMatch;
    const localParamPattern = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/antml:parameter>/gi;
    while ((paramMatch = localParamPattern.exec(paramsContent)) !== null) {
      const paramName = paramMatch[1];
      let paramValue = paramMatch[2];

      if (paramValue.trim().startsWith("{") || paramValue.trim().startsWith("[")) {
        try {
          paramValue = JSON.parse(paramValue);
        } catch {
          // Keep as string
        }
      }
      params[paramName] = paramValue;
    }

    extractedTools.push({
      id: `toolu_xml_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      name: toolName,
      input: params
    });

    cleanedText = cleanedText.replace(standaloneInvokeMatch[0], "");
  }

  // Try simple invoke pattern (without antml: prefix)
  let simpleMatch;
  while ((simpleMatch = simpleInvokePattern.exec(cleanedText)) !== null) {
    const toolName = simpleMatch[1];
    const paramsContent = simpleMatch[2];
    const params = {};

    let paramMatch;
    const localParamPattern = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/parameter>/gi;
    while ((paramMatch = localParamPattern.exec(paramsContent)) !== null) {
      const paramName = paramMatch[1];
      let paramValue = paramMatch[2];

      if (paramValue.trim().startsWith("{") || paramValue.trim().startsWith("[")) {
        try {
          paramValue = JSON.parse(paramValue);
        } catch {
          // Keep as string
        }
      }
      params[paramName] = paramValue;
    }

    extractedTools.push({
      id: `toolu_xml_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      name: toolName,
      input: params
    });

    cleanedText = cleanedText.replace(simpleMatch[0], "");
  }

  // Clean up any remaining whitespace from removals
  cleanedText = cleanedText.trim();

  return { cleanedText, extractedTools };
}

function buildClaudeResponse(request, fullText, toolUses, reasoningInfo = null, actualUsage = null, resolvedModel = null) {
  // Extract any XML-formatted tool calls from the text
  const { cleanedText, extractedTools } = extractXmlToolCalls(fullText);

  // Merge extracted XML tools with toolUseEvent tools
  const allToolUses = [...toolUses, ...extractedTools];

  const content = [];
  if (reasoningInfo?.text) {
    const thinkingBlock = {
      type: "thinking",
      thinking: reasoningInfo.text
    };
    if (reasoningInfo.signature) {
      thinkingBlock.signature = reasoningInfo.signature;
    }
    content.push(thinkingBlock);
  }

  if (cleanedText) {
    content.push({
      type: "text",
      text: cleanedText
    });
  }

  for (const toolUse of allToolUses) {
    let input = toolUse.input;
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        input = { raw: input };
      }
    }

    content.push({
      type: "tool_use",
      id: toolUse.id,
      name: toolUse.name,
      input: input || {}
    });
  }

  if (content.length === 0) {
    content.push({
      type: "text",
      text: ""
    });
  }

  let outputText = cleanedText || "";
  for (const tu of allToolUses) {
    outputText += JSON.stringify(tu.input || {});
  }

  const thinkingTokens = reasoningInfo?.text ? estimateTokens(reasoningInfo.text) : 0;
  const estimatedInput = estimateInputTokens(request);
  const estimatedOutput = estimateTokens(outputText) + thinkingTokens;

  const actualInputTokens = actualUsage
    ? (actualUsage.uncachedInputTokens || 0) +
      (actualUsage.cacheReadInputTokens || 0) +
      (actualUsage.cacheWriteInputTokens || 0)
    : 0;
  const actualOutputTokens = actualUsage?.outputTokens || 0;

  const usage = {
    input_tokens: actualInputTokens > 0 ? actualInputTokens : estimatedInput,
    output_tokens: actualOutputTokens > 0 ? actualOutputTokens : estimatedOutput
  };
  if (thinkingTokens > 0) {
    usage.output_tokens_details = {
      thinking_tokens: thinkingTokens
    };
  }

  return {
    id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
    type: "message",
    role: "assistant",
    model: resolvedModel || request.model || "kiro",
    content,
    stop_reason: allToolUses.length > 0 ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage
  };
}

function addHeaders(client, contentCollectionEnabled, agentMode, authMethod, additionalModelRequestFields) {
  if (!contentCollectionEnabled) {
    client.middlewareStack.add(
      (next) => async (args) => {
        args.request.headers = {
          ...args.request.headers,
          "x-amzn-codewhisperer-optout": "true"
        };
        return next(args);
      },
      { step: "build", name: "optoutHeaderMiddleware" }
    );
  }

  if (agentMode) {
    client.middlewareStack.add(
      (next) => async (args) => {
        args.request.headers = {
          ...args.request.headers,
          "x-amzn-kiro-agent-mode": agentMode
        };
        return next(args);
      },
      { step: "build", name: "agentModeHeaderMiddleware" }
    );
  }

  if (authMethod === "external_idp") {
    client.middlewareStack.add(
      (next) => async (args) => {
        args.request.headers = {
          ...args.request.headers,
          TokenType: "EXTERNAL_IDP"
        };
        return next(args);
      },
      { step: "build", name: "externalIdpHeaderMiddleware" }
    );
  }

  if (additionalModelRequestFields && Object.keys(additionalModelRequestFields).length > 0) {
    client.middlewareStack.add(
      (next) => async (args) => {
        if (args.request && typeof args.request.body === "string") {
          try {
            const parsed = JSON.parse(args.request.body);
            parsed.additionalModelRequestFields = additionalModelRequestFields;
            const updatedBody = JSON.stringify(parsed);
            args.request.body = updatedBody;
            if (args.request.headers) {
              for (const key of Object.keys(args.request.headers)) {
                if (key.toLowerCase() === "content-length") {
                  args.request.headers[key] = String(Buffer.byteLength(updatedBody, "utf8"));
                }
              }
            }
          } catch {
            // Keep original body if not JSON
          }
        }
        return next(args);
      },
      { step: "build", name: "additionalModelRequestFieldsMiddleware" }
    );
  }
}

function buildRequestHeaders(token, options, extraHeaders = {}) {
  const headers = {
    Authorization: `Bearer ${token.accessToken}`,
    ...extraHeaders
  };

  if (!options.contentCollectionEnabled) {
    headers["x-amzn-codewhisperer-optout"] = "true";
  }

  if (options.agentMode) {
    headers["x-amzn-kiro-agent-mode"] = options.agentMode;
  }

  if (token.authMethod === "external_idp") {
    headers.TokenType = "EXTERNAL_IDP";
  }

  return headers;
}

function sendHttpRequest(method, endpoint, requestPath, headers, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    const request = https.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      method,
      path: requestPath,
      headers
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          statusCode: response.statusCode || 0,
          body: text
        });
      });
    });

    request.on("error", reject);

    if (body) {
      request.write(body);
    }

    request.end();
  });
}

function parseJsonResponse(response, actionName) {
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`${actionName} failed with status ${response.statusCode}: ${response.body}`);
  }

  if (!response.body) {
    return {};
  }

  return JSON.parse(response.body);
}

async function listAvailableProfiles(token, options) {
  let nextToken;
  const profiles = [];

  do {
    const body = JSON.stringify({
      ...(nextToken ? { nextToken } : {})
    });
    const response = await sendHttpRequest(
      "POST",
      options.endpoint,
      "/ListAvailableProfiles",
      buildRequestHeaders(token, options, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body)
      }),
      body
    );

    const parsed = parseJsonResponse(response, "ListAvailableProfiles");
    profiles.push(...(Array.isArray(parsed.profiles) ? parsed.profiles : []));
    nextToken = parsed.nextToken;
  } while (nextToken);

  return profiles;
}

async function resolveProfileArn(token, options) {
  if (token.profileArn) {
    return token.profileArn;
  }

  const profiles = await listAvailableProfiles(token, options);
  const firstProfile = profiles.find((profile) => typeof profile?.arn === "string" && profile.arn.trim());
  if (!firstProfile) {
    throw new Error("No profile ARN available for Kiro model discovery");
  }

  const updatedToken = {
    ...token,
    profileArn: firstProfile.arn
  };
  writeJsonFile(options.tokenFilePath, updatedToken);
  return firstProfile.arn;
}

async function listAvailableModels(options) {
  const token = await refreshTokenIfNeeded(options.tokenFilePath, options.registrationCacheDirectory);
  const profileArn = await resolveProfileArn(token, options);
  const models = [];
  let defaultModel;
  let nextToken;

  do {
    const query = new URLSearchParams({
      origin: "AI_EDITOR",
      profileArn
    });

    if (nextToken) {
      query.set("nextToken", nextToken);
    }

    const response = await sendHttpRequest(
      "GET",
      options.endpoint,
      `/ListAvailableModels?${query.toString()}`,
      buildRequestHeaders(token, options),
      null
    );

    const parsed = parseJsonResponse(response, "ListAvailableModels");
    models.push(...(Array.isArray(parsed.models) ? parsed.models : []));
    if (!defaultModel && parsed.defaultModel) {
      defaultModel = parsed.defaultModel;
    }
    nextToken = parsed.nextToken;
  } while (nextToken);

  const availableModels = models
    .filter((model) => typeof model?.modelId === "string" && model.modelId.trim())
    .map((model) => ({
      id: model.modelId,
      name: model.modelName || model.modelId,
      description: model.description || null,
      rateMultiplier: model.rateMultiplier ?? null,
      rateUnit: model.rateUnit || null,
      maxInputTokens: model.tokenLimits?.maxInputTokens ?? null
    }));

  return {
    models: availableModels,
    defaultModel: defaultModel?.modelId
      ? {
          id: defaultModel.modelId,
          name: defaultModel.modelName || defaultModel.modelId,
          description: defaultModel.description || null,
          rateMultiplier: defaultModel.rateMultiplier ?? null,
          rateUnit: defaultModel.rateUnit || null,
          maxInputTokens: defaultModel.tokenLimits?.maxInputTokens ?? null
        }
      : null
  };
}

async function callKiroApi(request, options) {
  const wantsThinking = requestWantsThinking(request);
  const resolvedModelId = resolveKiroModelId(request.model, options.defaultModel, wantsThinking);
  const additionalModelRequestFields = buildAdditionalModelRequestFields(request, resolvedModelId);
  const conversationState = buildConversationState(request, resolvedModelId);
  const token = await refreshTokenIfNeeded(options.tokenFilePath, options.registrationCacheDirectory);
  const profileArn = await resolveProfileArn(token, options);

  const createClient = (accessToken, authMethod, extraFields) => {
    const c = new CodeWhispererStreaming({
      region: options.region,
      endpoint: options.endpoint,
      token: { token: accessToken }
    });
    addHeaders(
      c,
      options.contentCollectionEnabled,
      options.agentMode,
      authMethod,
      extraFields
    );
    return c;
  };

  const command = new GenerateAssistantResponseCommand({
    conversationState,
    profileArn
  });

  let response;
  try {
    const client = createClient(token.accessToken, token.authMethod, additionalModelRequestFields);
    response = await client.send(command);
  } catch (error) {
    if (error?.name === "AccessDeniedException" || error?.name === "UnauthorizedException") {
      const refreshedToken = await refreshTokenIfNeeded(options.tokenFilePath, options.registrationCacheDirectory);
      const retryClient = createClient(refreshedToken.accessToken, refreshedToken.authMethod, additionalModelRequestFields);
      response = await retryClient.send(command);
    } else if (error?.name === "ValidationException" && additionalModelRequestFields) {
      // Fallback without additionalModelRequestFields if model schema rejects thinking fields
      const fallbackClient = createClient(token.accessToken, token.authMethod, undefined);
      response = await fallbackClient.send(command);
    } else {
      throw error;
    }
  }

  const responseStream = response.generateAssistantResponseResponse || response.sendMessageResponse;
  if (!responseStream) {
    throw new Error("No response stream returned from Kiro API");
  }

  let fullText = "";
  let reasoningText = "";
  let reasoningSignature = null;
  let actualUsage = null;
  const toolUseMap = new Map();

  for await (const event of responseStream) {
    if (event.reasoningContentEvent) {
      if (typeof event.reasoningContentEvent.text === "string") {
        reasoningText += event.reasoningContentEvent.text;
      }
      if (typeof event.reasoningContentEvent.signature === "string" && event.reasoningContentEvent.signature) {
        reasoningSignature = event.reasoningContentEvent.signature;
      }
    }

    if (event.assistantResponseEvent?.content) {
      fullText += event.assistantResponseEvent.content;
    }

    if (event.toolUseEvent) {
      const id = event.toolUseEvent.toolUseId || `toolu_${toolUseMap.size + 1}`;
      const existing = toolUseMap.get(id) || {
        id,
        name: event.toolUseEvent.name || "tool",
        input: {}
      };

      if (event.toolUseEvent.name) {
        existing.name = event.toolUseEvent.name;
      }

      existing.input = mergeToolInput(existing.input, event.toolUseEvent.input);
      toolUseMap.set(id, existing);
    }

    if (event.metadataEvent?.tokenUsage) {
      actualUsage = event.metadataEvent.tokenUsage;
    }
  }

  return buildClaudeResponse(
    request,
    fullText,
    [...toolUseMap.values()],
    reasoningText ? { text: reasoningText, signature: reasoningSignature } : null,
    actualUsage,
    resolvedModelId
  );
}

async function main() {
  try {
    const rawInput = await readStdin();
    const payload = parseJson(rawInput);
    const action = payload.action || "chat";
    const request = payload.requestBody ? parseJson(payload.requestBody) : null;
    const options = {
      region: payload.options.region || "us-east-1",
      endpoint: payload.options.endpoint || "https://q.us-east-1.amazonaws.com",
      tokenFilePath: payload.options.tokenFilePath,
      registrationCacheDirectory: payload.options.registrationCacheDirectory,
      contentCollectionEnabled: !!payload.options.contentCollectionEnabled,
      agentMode: payload.options.agentMode || "vibe",
      defaultModel: payload.options.defaultModel || "claude-sonnet-4.6"
    };

    const response = action === "listModels"
      ? await listAvailableModels(options)
      : await callKiroApi(request, options);

    writeJson({
      statusCode: 200,
      body: JSON.stringify(response)
    });
  } catch (error) {
    const message = error?.message || "Unknown Kiro API error";
    let statusCode = 502;

    if (error?.name === "AccessDeniedException") {
      statusCode = 401;
    } else if (error?.name === "ThrottlingException") {
      statusCode = 429;
    } else if (error?.name === "ValidationException") {
      statusCode = 400;
    }

    // Kiro 上下文超限（"Input is too long."）转成 Anthropic 错误信封：
    // Claude Code 只认 error.message 为 "Input is too long." / "prompt is too long: N tokens > M maximum"
    // 才会走自动压缩/裁剪恢复流程，否则只会原样显示 400 并反复重试。
    if (statusCode === 400 && /input is too long/i.test(message)) {
      writeJson({
        statusCode: 400,
        body: JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Input is too long."
          }
        })
      });
      process.exitCode = 1;
      return;
    }

    writeJson(makeError(statusCode, "Kiro API request failed", message));
    process.exitCode = 1;
  }
}

main();
