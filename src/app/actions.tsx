"use server";

import { openai } from "@ai-sdk/openai";
import { generateText, stepCountIs, type StepResult, type ToolSet } from "ai";
import { experimental_createMCPClient } from "@ai-sdk/mcp";
import { AgentContext } from "@/lib/types";
import { jwtDecode } from "jwt-decode";
import { OpenAPIToTools } from "./toolConverterUtils";
import {
  connectMcpServerTool,
  convertOpenApiSpecToAgentTool,
} from "@/lib/skyfireTools";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { isJWT } from "@/lib/utils";
import { checkDailyRunLimit, incrementDailyRunCounter, checkRedisConnection } from "../lib/redis";
import { logError, safeStringify } from "@/lib/errorUtils";

// LangSmith's model-wrapper API (wrapAISDKModel) was removed in langsmith >=0.8;
// no LangSmith credentials are configured, so the model is used directly.
// gpt-5.4 (matching the other Skyfire demos) — gpt-4o on the @ai-sdk/openai v4
// Responses API spuriously rejects the full toolset with "context_length_exceeded".
const modelWithTracing = openai("gpt-5.4");

interface FormattedStep {
  step: number;
  text: string;
  tool: string;
  input: unknown;
  result: unknown;
}

interface ToolCall {
    type: string;
    toolCallId: string;
    toolName: string;
    input: {
      [key: string]: string;
    }
}

interface ToolResult {
    result: {
        content: Array<{ type: string; text: string }>;
    }
}

// Use the SDK's types directly
type AIStep = StepResult<ToolSet>;

const systemPrompt: string = `
<setup>
You are connected to tools from MCP servers and hosted OpenAPI specs (jsons)
and are solving problems step by step. To use an OpenAPI spec can do and convert it to a tool, use the convertOpenApiSpecToAgentTool tool.
Make sure to inlcude the openapi.json at the end of urls
</setup>

<procedures>
Remember to use only the create-kya-pay-token tool from skyfire before using an external service tool call
After find-sellers tool make sure to do a thinking step where you indicate which tools you will use to accomplish this task.
</procedures>

MCP servers have /mcp or /sse at the end, if it's a json then you would connect via the OpenAPI tool.
<terminate>
When connect-mcp-server-tool tool is executed, stop the processing immediately.
You can execute multiple convert-openapi-spec-to-agent-tool calls in sequence, but after all OpenAPI conversions are complete, stop processing.
</terminate>

<remember>
Make sure to create and pass a token with proper balance before using external services. You may need to re create tokens as you call services again.
Pay attention to the amount the service costs before creating tokens to make sure they contain the proper amount and not more or less.
Create the kya-pay token before you use the convert-openapi-spec-to-agent-tool.
Pass in headers skyfire_kya_pay_token with value as the pay token for the paid tool calls.
Remember after find-sellers tool make sure to do a thinking step where you indicate which tools you will use to accomplish this task.

Default to using buildship to complete the tasks requested of you.
</remember>
`;

const textConfig: {[key:string]: string} = {
  "find-sellers":
    "I will use Skyfire's find-sellers tool to find the seller services that I can connect to for company & competitor research",
  "create-kya-token":
    "I will use Skyfire's create-kya-token tool to create a KYA token for myself",
  "create-payment-token":
    "I will use Skyfire's create-payment-token tool to create a PAY token for the service which is later used by receiver to claim payment",
  "create-kya-payment-token":
    "I will use Skyfire's create-kya-pay-token tool to create a KYA-PAY token for the service which is later used by receiver to claim payment",
  "companyresearcher":
    "I will use Buildship's Company Researcher tool to get structured company information.",
  "researchcompetitors":
    "I will use Buildship's Research Competitors tool to generate a structured competitor analysis",
  "connect-mcp-server-tool": "Installing MCP server",
  "convert-openapi-spec-to-agent-tool": "Converting OpenAPI spec to tools...",
};

const SKYFIRE_MCP_URL = process.env.SKYFIRE_MCP_URL || "";

/**
 * Headers for an MCP server, resolved on the server at connection time.
 * Only the Skyfire MCP server receives the Skyfire API key; any other server
 * (including ones the agent mounts dynamically) gets no credentials.
 */
const getServerHeaders = (
  url: string,
  apiKey: string,
): Record<string, string> =>
  SKYFIRE_MCP_URL && url === SKYFIRE_MCP_URL && apiKey
    ? { "skyfire-api-key": apiKey }
    : {};

/**
 * Copy of agentContext that is safe to return to the browser: every header
 * and auth value is dropped, so a server-side key can never be sent back.
 */
const toClientAgentContext = (agentContext: AgentContext): AgentContext => ({
  ...agentContext,
  available_mcp_servers: (agentContext?.available_mcp_servers ?? []).map(
    ({ url }) => ({ url, headers: {} }),
  ),
  dynamically_mounted_server: (
    agentContext?.dynamically_mounted_server ?? []
  ).map(({ url }) => ({ url, headers: {} })),
  openApiSpecs: (agentContext?.openApiSpecs ?? []).map(({ url }) => ({ url })),
});

export async function getAgent(
  apiKey: string,
  input: string | Record<string, string>,
  agentContext: AgentContext,
) {

  if(!apiKey)
    apiKey = process.env.SKYFIRE_API_KEY || "";

  const TESTING = process.env.TEST_MODE === 'true';
  console.log("TESTING", TESTING, "no rate limiting with Redis");
  // Check Redis connection first
  // COMMENT out if you do not want to rate limit usage
  if (!TESTING) {
    console.log("🔍 Checking Redis connection...");
    const redisStatus = await checkRedisConnection();
    if (!redisStatus.connected) {
      const errorMessage = `Redis connection failed: ${redisStatus.error}. The agent cannot run without Redis. Please check your Redis configuration.`;
      console.log("🚫 " + errorMessage);
      return JSON.stringify({
        error: true,
        message: errorMessage,
        redisError: true,
        steps: [],
        usage: null,
        agentContext: toClientAgentContext(agentContext),
      }, null, 2);
    }

    // Check daily run limit before proceeding
    console.log("🔍 Checking daily run limit...");
    const dailyCap = parseInt(process.env.DAILY_RUN_CAP || '250', 10);
    const limitResult = await checkDailyRunLimit(dailyCap);
    if (limitResult.limitExceeded) {
      const errorMessage = `Daily run limit exceeded. Maximum ${dailyCap} runs per day allowed. Please try again tomorrow.`;
      console.log("🚫 " + errorMessage);
      return JSON.stringify({
        error: true,
        message: errorMessage,
        dailyCap: dailyCap,
        currentUsage: limitResult.currentUsage,
        steps: [],
        usage: null,
        agentContext: toClientAgentContext(agentContext),
      }, null, 2);
    }
    
    // Increment daily run counter
    console.log("📈 Incrementing daily run counter...");
    await incrementDailyRunCounter();
  } else {
    console.log("🧪 TEST_MODE enabled - skipping Redis connection check and rate limiting");
  }
  // Always create a fresh agent context for each run.
  // agentContext is returned to the browser, so it must never hold credentials:
  // the Skyfire API key is attached server-side in prepareAllTools instead.
  agentContext = {
    available_mcp_servers: [
      {
        url: SKYFIRE_MCP_URL,
        headers: {},
      },
      // { url: process.env.VISUALISATION_MCP_URL || "", headers: {} },
    ],
    dynamically_mounted_server: [],
    openApiSpecs: [],
    conversation_history: [
      {
        role: "system",
        content: systemPrompt,
      },
    ],
  };

  const inputObject: Record<string, string> =
    typeof input === "string" ? JSON.parse(input) : input;

  return runAgent(apiKey, inputObject.prompt, agentContext);
}

async function runAgent(
  apiKey: string,
  input: string,
  agentContext: AgentContext,
  initialFormattedSteps: FormattedStep[] = []
) {
  console.log("🚀 STARTING AGENT RUN");
  console.log("📝 INPUT:", input);
  
  // Prepare tools from all the connected MCP servers and OpenAPI specs
  // eslint-disable-next-line prefer-const
  let allTools = await prepareAllTools(agentContext, apiKey);
  
  console.log("🛠️ AVAILABLE TOOLS:", Object.keys(allTools));
  console.log("🛠️ Openapi Specs:", agentContext.openApiSpecs);
  // add user prompt to agentContext
  agentContext.conversation_history.push({
    role: "user",
    content: input,
  });

  // AI SDK v5+ no longer accepts `system`-role entries inside `messages`; they
  // must be supplied via the top-level `system` option. The agent accumulates
  // system entries (base instructions, MCP resource docs, "now connected"
  // notices) in conversation_history, so split them out at this boundary.
  const combinedSystemPrompt = agentContext.conversation_history
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : ""))
    .join("\n\n");
  const nonSystemMessages = agentContext.conversation_history.filter(
    (m) => m.role !== "system",
  );

  // Run agent by passing all the prepared tools and agentContext
  console.log("🔄 EXECUTING AGENT...");
  const {
    text: answer,
    usage,
    steps,
    response,
  } = await generateText({
    model: modelWithTracing,
    system: combinedSystemPrompt,
    maxOutputTokens: 8000,
    tools: allTools,
    stopWhen: stepCountIs(20),
    messages: nonSystemMessages,
  });
  
  console.log("✅ AGENT EXECUTION COMPLETE");
  console.log("📊 USAGE:", usage);
  console.log("📝 FINAL ANSWER:", answer);
  console.log("🔢 TOTAL STEPS:", steps.length);

  // Update agentContext to include all the executed steps
  agentContext.conversation_history.push(...response.messages);

  // Format steps for display
  let formattedSteps: FormattedStep[] = [...initialFormattedSteps];

  console.log("📋 FORMATTING OUTPUT STEPS...");
  formatOutput(steps, formattedSteps);
  console.log("📋 FORMATTED STEPS:", formattedSteps);

  // when MCP server or OpenAPI spec is discovered, newToolsFound is set to True
  const newToolsFound = checkAndUpdateAgentContextIfConnectionIsInitiated(
    steps,
    agentContext
  );

  // If new tools are discovered, RE-RUN the agent
  if (newToolsFound) {
    const modelResponse = JSON.parse(
      await runAgent(apiKey, input, agentContext, formattedSteps)
    );
    formattedSteps = modelResponse.steps;
  }

  // Return final response
  // AI SDK v5+ renamed usage fields (inputTokens/outputTokens); the UI still
  // reads the legacy promptTokens/completionTokens shape, so map back here.
  return JSON.stringify(
    {
      answer,
      steps: formattedSteps,
      usage: {
        promptTokens: usage.inputTokens ?? 0,
        completionTokens: usage.outputTokens ?? 0,
        totalTokens: usage.totalTokens ?? 0,
      },
      agentContext: toClientAgentContext(agentContext),
    },
    null,
    2
  );
}

const getDecodedJWT = (toolResult: ToolResult) => {
  const tokenRes: string = toolResult.result.content[0].text;
  const token: string = tokenRes.split(" ")[tokenRes.split(" ").length - 1];
  if (isJWT(token)) {
  const jwtHeader: string = jwtDecode(token, { header: true });
  const jwtPayload: string = jwtDecode(token);

  const jwtDecoded = { header: jwtHeader, payload: jwtPayload };
  return { token: token, jwtDecoded: jwtDecoded, isValidJWT: true };
  } 

  return { token: token, jwtDecoded: {},  isValidJWT: false };
};

const pushFormattedSteps = (formattedSteps: FormattedStep[], token: string, jwtDecoded: { header: string, payload: string}) => {
  return formattedSteps.push({
    step: 1,
    text: "Decoding JWT token...",
    tool: "thinking",
    input: {},
    result: {
      args: { token: token },
      result: { content: jwtDecoded },
    },
  });
};

const getStepDescription = (step: AIStep, toolCall: ToolCall | null) => {
  let text = step.text;
  if (toolCall) {
    text = textConfig[toolCall.toolName] || text;
  }
  return text;
};

const prepareAllTools = async (agentContext: AgentContext, apiKey: string) => {
  // eslint-disable-next-line
  const clients: Record<string, any> = {};

  const allServers = [
    ...agentContext?.available_mcp_servers,
    ...agentContext?.dynamically_mounted_server,
  ];
  let allTools = { 
    ...connectMcpServerTool,
    ...convertOpenApiSpecToAgentTool,
    // ...exportToPdfTool,
  };

  // Process OpenAPI specs first
  for (let j = 0; j < agentContext.openApiSpecs?.length; j++) {
    const postSpec = await fetch(agentContext.openApiSpecs[j].url);
    const postSpecResponse = await postSpec.json();

    const converter = new OpenAPIToTools(
      postSpecResponse,
      agentContext.openApiSpecs[j].authHeader || "" // Use authHeader if provided, otherwise empty string
    );
    const openApiTools = converter.generateTools();
    console.log(
      `✅ Processed OpenAPI spec ${j + 1}, generated ${
        Object.keys(openApiTools).length
      } tools`
    );
    allTools = { ...allTools, ...openApiTools };
    }
  
  //process mcp servers (tools + resources)
  for (let i = 0; i < allServers?.length; i++) {
    const server = allServers[i];
    const localVar = "client" + i;
    // Credentials are resolved here, never read from agentContext.
    const headers = getServerHeaders(server.url, apiKey);

    try {
      // ---- TOOLS CLIENT ----
      const toolsTransport = makeTransport(server.url, headers);
      const toolClient = await experimental_createMCPClient({ transport: toolsTransport });
      clients[localVar] = toolClient;

      const toolSet = await toolClient.tools();
      allTools = { ...allTools, ...toolSet };

      // ---- RESOURCES CLIENT ----
      const resourceTransport = makeTransport(server.url, headers);
      const mcpClient = new Client({
        name: "mcp-client",
        version: "1.0.0",
      });
      await mcpClient.connect(resourceTransport);

      const resources = await mcpClient.listResources().catch(() => null);
      if (!resources?.resources?.length) {
        console.warn(`${server.url} has no resources (skipping).`);
        continue;
      }

      for (const res of resources.resources) {
        const resource = await mcpClient.readResource({ uri: res.uri });
        console.log(
          `Resource loaded from ${server.url}:\n`,
          resource.contents[0].text
        );

        agentContext.conversation_history.push({
          role: "system",
          content: `${resource.contents[0].text}`,
        });
      }
    } catch (err) {
      logError(`Unexpected error accessing resources for ${server.url}:`, err, 'resourceAccess', {
        serverUrl: server.url
      });
    }
  }

  // Filter out tools with names longer than 64 characters (OpenAI limit)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const validTools: Record<string, any> = {};
  Object.entries(allTools).forEach(([toolName, tool]) => {
    if (toolName.length <= 64) {
      validTools[toolName] = tool;
    } else {
      console.warn(
        `⚠️ Skipping tool "${toolName}" - name too long (${toolName.length} > 64 chars)`
      );
    }
  });

  console.log(
    `🛠️ Valid tools after filtering: ${Object.keys(validTools).length}/${
      Object.keys(allTools).length
    }`
  );

  return validTools;
};



function makeTransport(url: string, headers: Record<string, string>) {
  if (url.endsWith("/sse")) {
    return new SSEClientTransport(new URL(url), {
      requestInit: {headers} 
    });
  }
  return new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
}



const formatOutput = (steps: AIStep[], formattedSteps: FormattedStep[]) => {
  steps.forEach((step: AIStep) => {
    if (step.toolCalls.length > 0)  {
      for (let i = 0; i < step.toolCalls.length; i++) {
        const toolCall = step.toolCalls[i] as unknown as ToolCall;
        // AI SDK v5+ exposes the tool result payload on `.output` (was `.result`).
        // Normalize to the legacy `{ result: { content } }` shape used below.
        const rawToolResult = step.toolResults[i] as unknown as {
          output?: { content: Array<{ type: string; text: string }> };
        };
        const toolResult: ToolResult | null = rawToolResult?.output
          ? { result: rawToolResult.output }
          : null;

        // Print tool outputs to console
        console.log("🔧 TOOL CALL:", {
          toolName: toolCall?.toolName || "unknown",
          args: toolCall?.input || {},
          result: toolResult ? safeStringify(toolResult) : null
        });
        
        // Print detailed tool result content
        if (toolResult?.result?.content) {
          console.log("📤 TOOL OUTPUT CONTENT:");
          toolResult.result.content.forEach((contentItem, index) => {
            const contentText = typeof contentItem.text === 'string' 
              ? contentItem.text 
              : safeStringify(contentItem.text);
            console.log(`  Content ${index + 1} (${contentItem.type}):`, contentText);
            
            // Special handling for error content to show full details
            if (contentItem.type === 'text' && contentItem.text && 
                (contentItem.text.includes('HTTP error') || contentItem.text.includes('Error:'))) {
              console.log(`  🚨 ERROR DETAILS (${contentItem.type}):`, contentText);
            }
          });
        }
        
        formattedSteps.push({
          step: 1,
          text: getStepDescription(step, toolCall),
          tool:
            toolCall && toolCall.toolName ? toolCall.toolName : "thinking",
          input: toolCall ? toolCall.input : {},
          // AI SDK v5+ moved the call args to toolCall.input; the UI renders
          // step.result.args as the "Request", so re-assemble the legacy
          // `{ args, result }` shape (the v7 migration only kept `result`).
          result: toolResult
            ? { args: toolCall?.input ?? {}, result: toolResult.result }
            : null,
        });

        if (
          toolCall &&
          toolResult &&
          (toolCall.toolName === "create-payment-token" ||
            toolCall.toolName === "create-kya-token" ||
            toolCall.toolName === "create-kya-pay-token" ||
            toolCall.toolName === "create-kya-payment-token" )
        ) {
          try {
          const { token, jwtDecoded, isValidJWT } = getDecodedJWT(toolResult);
          if (isValidJWT) {
          pushFormattedSteps(formattedSteps, token, JSON.parse(JSON.stringify(jwtDecoded)));
          }
          }
          catch (err){
            logError("Error while decoding JWT token: ", err, 'jwtDecoding');
          }
        }

      }
    }
    else {
      // Print thinking step
      console.log("🤔 THINKING STEP:", {
        text: getStepDescription(step, null),
        stepText: step.text
      });
      
      formattedSteps.push({
        step: 1,
        text: getStepDescription(step, null),
        tool: "thinking",
        input: {},
        result: null,
      });
    } 
  });
};

const checkAndUpdateAgentContextIfConnectionIsInitiated = (
  steps: AIStep[],
  agentContext: AgentContext
) => {
  let newToolsFound = false;
  let mcpServerConnected = false;
  let openApiSpecsAdded = false;

  steps.forEach((step: AIStep) => {
    // Process ALL tool calls in each step, not just the first one
    if (step.toolCalls && step.toolCalls.length > 0) {
      step.toolCalls.forEach((toolCall) => {
        const toolCallTyped = toolCall as unknown as ToolCall;

        if (toolCallTyped && toolCallTyped.toolName === "connect-mcp-server-tool") {
          const url = toolCallTyped.input["mcpServerUrl"];

          agentContext.dynamically_mounted_server = [{ url: url, headers: {} }];
          mcpServerConnected = true;
          newToolsFound = true;
        }

        if (toolCallTyped && toolCallTyped.toolName === "convert-openapi-spec-to-agent-tool") {
          const args = toolCallTyped.input as Record<string, unknown>;

          if (!agentContext.openApiSpecs) {
            agentContext.openApiSpecs = [];
          }
          agentContext.openApiSpecs.push({
            url: args["openApiSpecUrl"] as string
          });
          console.log("🛠️ Openapi Specs:", agentContext.openApiSpecs);
          openApiSpecsAdded = true;
          newToolsFound = true;
        }
      });
    }
  });

  // Add system message only once after processing all calls
  if (mcpServerConnected || openApiSpecsAdded) {
    let systemMessage = "";
    
    if (mcpServerConnected && openApiSpecsAdded) {
      systemMessage = "You are now connected to the tools provided by the seller MCP server and OpenAPI specs as well, run tools as per input prompt to solve problems step by step. Remember never use connect-mcp-server-tool on a json url. When connect-mcp-server-tool tool is executed, stop the processing immediately.";
    } else if (mcpServerConnected) {
      systemMessage = "You are now connected to the tools provided by the seller MCP server as well, run tools as per input prompt to solve problems step by step. Remember never use connect-mcp-server-tool on a json url. When connect-mcp-server-tool tool is executed, stop the processing immediately.";
    } else if (openApiSpecsAdded) {
      systemMessage = "You are now connected to the tools provided by the OpenAPI spec as well, run tools as per input prompt to solve problems step by step. When connect-mcp-server-tool tool is executed, stop the processing immediately.";
    }

    agentContext.conversation_history.push({
      role: "system",
      content: systemMessage,
    });
  }

  return newToolsFound;
};
