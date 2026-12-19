import type { ToolResponse } from '@server/types';
import type {
  AudioContent,
  BlobResourceContents,
  EmbeddedResource,
  ImageContent,
  TextContent,
} from '@modelcontextprotocol/server';

export type { ToolResponse };

type AdditionalContentBlock =
  | ImageContent
  | AudioContent
  | EmbeddedResource
  | { type: 'resource'; resource: BlobResourceContents };

/**
 * Fluent builder for MCP tool responses.
 *
 * Replaces the verbose 14-line deep-nesting pattern:
 * ```
 * return { content: [{ type: 'text', text: JSON.stringify({...}, null, 2) }] };
 * ```
 *
 * With a chainable API:
 * ```
 * return R.ok().set('driver', 'chrome').json();
 * ```
 */
export class ResponseBuilder {
  private payload: Record<string, unknown> = {};
  private hasMcpError = false;
  private additionalContent: AdditionalContentBlock[] = [];
  private useStructuredContent = false;

  /** Mark as success (sets `success: true`). */
  ok(): this {
    this.payload.success = true;
    return this;
  }

  /**
   * Mark as failure (sets `success: false, error: <message>, message: <message>`).
   *
   * A `ToolError`'s `code` is carried onto the payload as well. Without it the
   * serialized response is indistinguishable from any other failure, so
   * downstream classification (the worker's `dim_label`, an agent choosing
   * whether to retry) can only guess from prose. `code` is a short closed-set
   * identifier, not a detail payload — it leaks nothing the error message does
   * not already say.
   * @param error Error object (or anything stringifiable). A `code` property is carried over.
   * @param prefix Optional user-facing prefix prepended to the error message. The error
   *   object itself is still what gets inspected for `code`, so callers that need both a
   *   descriptive message AND the classification can pass both instead of flattening the
   *   error into a string (which destroys `code`).
   */
  fail(error: unknown, prefix?: string): this {
    this.payload.success = false;
    this.hasMcpError = true;
    const base = error instanceof Error ? error.message : String(error);
    const msg = prefix ? `${prefix}${base}` : base;
    this.payload.error = msg;
    this.payload.message = msg;
    // `error` is typed `unknown` and callers do pass null/undefined (a rejected
    // page.evaluate promise rejects WITH null). Guard before reading a property.
    if (typeof error === 'object' && error !== null) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && code.length > 0) {
        this.payload.code = code;
      }
    }
    return this;
  }

  /** Set a single key-value pair. */
  set(key: string, value: unknown): this {
    this.payload[key] = value;
    return this;
  }

  /** Merge multiple fields at once. */
  merge(fields: Record<string, unknown>): this {
    Object.assign(this.payload, fields);
    return this;
  }

  /** Set MCP-level `isError: true` on the response envelope. */
  mcpError(): this {
    this.hasMcpError = true;
    return this;
  }

  /** Push an image block to the final response. */
  image(base64: string, mimeType: string): this {
    this.additionalContent.push({
      type: 'image',
      data: base64,
      mimeType,
    });
    return this;
  }

  /** Push an embedded resource block to the final response. */
  embeddedResource(uri: string, text: string, mimeType = 'text/plain'): this {
    this.additionalContent.push({
      type: 'resource',
      resource: {
        uri,
        text,
        mimeType,
      },
    });
    return this;
  }

  /** Push a binary blob resource block (MCP 2.0 / 2025-11-25 BlobResourceContents). */
  blobResource(uri: string, base64Blob: string, mimeType = 'application/octet-stream'): this {
    this.additionalContent.push({
      type: 'resource',
      resource: {
        uri,
        blob: base64Blob,
        mimeType,
      },
    });
    return this;
  }

  /** Push an audio content block (MCP 2.0 / 2025-11-25 AudioContent). */
  audio(base64Data: string, mimeType = 'audio/wav'): this {
    this.additionalContent.push({
      type: 'audio',
      data: base64Data,
      mimeType,
    });
    return this;
  }

  /** Send output payload natively as `structuredContent` in the MCP envelope instead of stringifying inside text block. */
  structured(): this {
    this.useStructuredContent = true;
    return this;
  }

  /**
   * Build the ToolResponse. Handles text vs structured plus extra blocks.
   * Optionally merges extra fields before building.
   */
  json(fields?: Record<string, unknown>): ToolResponse {
    if (fields) {
      this.merge(fields);
    }
    const textContent: TextContent = { type: 'text', text: JSON.stringify(this.payload, null, 2) };
    const content = [textContent, ...this.additionalContent];
    // Carry the payload's `success` boolean on the envelope so the execution
    // pipeline can read it without re-parsing the text content (see
    // MCPServer.execution.ts success extraction). Note: the MCP SDK's
    // CallToolResultSchema extends ResultSchema = z.looseObject(...) (zod
    // passthrough), so it does NOT strip this unknown field — `success` reaches
    // the client as-is. Clients parse tool results leniently, so the extra
    // boolean is harmless. Keep the field: removing it would reintroduce the
    // JSON.parse of the text content that the pipeline is avoiding.
    const success = typeof this.payload.success === 'boolean' ? this.payload.success : undefined;

    return {
      content,
      ...(this.hasMcpError ? { isError: true } : {}),
      ...(this.useStructuredContent ? { structuredContent: this.payload } : {}),
      ...(success !== undefined ? { success } : {}),
    } as ToolResponse;
  }

  /** Alias for json(). */
  build(fields?: Record<string, unknown>): ToolResponse {
    return this.json(fields);
  }

  /** Build a ToolResponse from an arbitrary value (no success/error wrapper). */
  static raw(data: unknown): ToolResponse {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
  }

  /**
   * Build a ToolResponse from a plain text string.
   * Setting `isError = true` returns a soft error for macro compatibility
   * without triggering a JSON-RPC ErrorCode.
   */
  static text(text: string, isError = false): ToolResponse {
    return {
      content: [{ type: 'text', text }],
      ...(isError ? { isError: true } : {}),
    };
  }

  /**
   * Safely extract and parse JSON from an MCP ToolResponse.
   * Useful for consuming tool results in workflow/orchestration logic.
   */
  static parse<T = any>(response: ToolResponse): T {
    if (!response.content || response.content.length === 0) {
      throw new Error('ToolResponse has no content');
    }
    const textBlock = response.content.find((c) => c.type === 'text');
    if (!textBlock || !('text' in textBlock)) {
      throw new Error('ToolResponse has no text content block');
    }
    try {
      return JSON.parse(textBlock.text) as T;
    } catch (e) {
      throw new Error(
        `Failed to parse tool result as JSON: ${String(e)}\nRaw text: ${textBlock.text.substring(0, 500)}`,
        { cause: e },
      );
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isToolResponse(value: unknown): value is ToolResponse {
  if (!isRecord(value) || !Array.isArray(value['content'])) {
    return false;
  }
  const [first] = value['content'];
  return isRecord(first) && typeof first['type'] === 'string';
}

/** Safely execute an async handler, returning success/error ToolResponse automatically. */
export function handleSafe(
  fn: () => Promise<Record<string, unknown>> | Promise<ToolResponse> | Promise<unknown>,
): Promise<ToolResponse> {
  return fn()
    .then((data) =>
      isToolResponse(data)
        ? data
        : new ResponseBuilder()
            .ok()
            .merge(data as Record<string, unknown>)
            .json(),
    )
    .catch((error) => new ResponseBuilder().fail(error).json());
}

/** Shorthand factory — the primary entry point for building responses. */
export const R = {
  /** Start a success response (`{ success: true, ... }`). */
  ok: () => new ResponseBuilder().ok(),
  /** Start a failure response (`{ success: false, error: "..." }`). */
  fail: (error: unknown, prefix?: string) => new ResponseBuilder().fail(error, prefix),
  /** Wrap an existing object as-is (no success/error wrapper). */
  raw: (data: unknown) => ResponseBuilder.raw(data),
  /** Wrap a plain text string. */
  text: (text: string, isError = false) => ResponseBuilder.text(text, isError),
  /** Parse a response back into an object. */
  parse: <T = any>(response: ToolResponse) => ResponseBuilder.parse<T>(response),
};
