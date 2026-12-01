import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export async function realMcpClient(token: string, transcriptName?: string) {
  const transcript: Array<{ direction: string; message: unknown }> = [];
  const transport = new StreamableHTTPClientTransport(
    new URL(`${process.env.API_ORIGIN ?? "http://127.0.0.1:3001"}/mcp`),
    {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    },
  );
  if (transcriptName) {
    let incoming = transport.onmessage;
    Object.defineProperty(transport, "onmessage", {
      configurable: true,
      get: () => incoming,
      set: (handler) => {
        incoming = (message) => {
          transcript.push({ direction: "received", message });
          handler?.(message);
        };
      },
    });
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      transcript.push({ direction: "sent", message });
      return send(message, options);
    };
  }
  const client = new Client(
    { name: "nodera-acceptance-client", version: "1.0.0" },
    { capabilities: {} },
  );
  await client.connect(transport);
  if (transport.protocolVersion !== "2025-11-25")
    throw new Error(`Unexpected MCP protocol ${transport.protocolVersion}`);
  if (transcriptName) {
    const close = client.close.bind(client);
    client.close = async () => {
      await close();
      const directory = process.env.EVIDENCE_DIR ?? path.resolve("artifacts");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, transcriptName),
        JSON.stringify(
          {
            protocolVersion: transport.protocolVersion,
            authorization: "redacted",
            transcript,
          },
          null,
          2,
        ),
      );
    };
  }
  return { client, transport, transcript };
}
