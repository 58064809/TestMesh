import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { UploadLike } from "./sources.js";

export interface RequirementSourceDocument extends UploadLike {
  origin: {
    provider: "feishu_mcp";
    mode: "live" | "simulated";
    externalId: string;
    revision: string;
    sourceUrl: string;
  };
}

export interface FeishuMcpClient {
  fetchDocument(input: { documentToken: string }): Promise<RequirementSourceDocument>;
}

export class FeishuMcpRequirementSourceConnector {
  constructor(private readonly client: FeishuMcpClient) {}

  fetch(documentToken: string) {
    if (!documentToken.trim()) throw new Error("飞书文档标识不能为空");
    return this.client.fetchDocument({ documentToken: documentToken.trim() });
  }
}

export class SimulatedFeishuMcpClient implements FeishuMcpClient {
  async fetchDocument(): Promise<RequirementSourceDocument> {
    const filename = "approved-prd-smart-shopping-v1.0.md";
    const path = fileURLToPath(new URL(`../../examples/ai-application/${filename}`, import.meta.url));
    return {
      originalname: filename,
      mimetype: "text/markdown",
      buffer: await readFile(path),
      origin: {
        provider: "feishu_mcp",
        mode: "simulated",
        externalId: "mock-feishu-smart-shopping-prd-v1",
        revision: "V1.0",
        sourceUrl: "feishu://simulated/mock-feishu-smart-shopping-prd-v1",
      },
    };
  }
}
